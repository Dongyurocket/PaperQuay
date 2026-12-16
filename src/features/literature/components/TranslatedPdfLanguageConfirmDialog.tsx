import { useEffect, useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';

interface Props {
  paperTitle: string;
  fileName: string;
  defaultLanguage?: string | null;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (language: string | null) => Promise<void> | void;
}

const LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'ja', 'de', 'fr', 'es', 'ko'];
const LANGUAGE_ALIASES: Record<string, string> = {
  chinese: 'zh-CN', 'simplified chinese': 'zh-CN', 'traditional chinese': 'zh-TW',
  english: 'en', japanese: 'ja', german: 'de', french: 'fr', spanish: 'es', korean: 'ko',
};

export default function TranslatedPdfLanguageConfirmDialog({ paperTitle, fileName, defaultLanguage, busy = false, onClose, onConfirm }: Props) {
  const l = useLocaleText();
  const presetSelectId = useId();
  const customInputId = useId();
  const [language, setLanguage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    try { setLanguage(defaultLanguage ? Intl.getCanonicalLocales(defaultLanguage)[0] : ''); }
    catch { setLanguage(LANGUAGE_ALIASES[defaultLanguage?.trim().toLowerCase() ?? ''] ?? ''); }
  }, [defaultLanguage]);
  const isBusy = busy || submitting;

  return <Dialog open onClose={() => { if (!isBusy) onClose(); }} size="md" dismissOnBackdrop={!isBusy} labelledBy="attach-translated-language-title">
    <form className="p-5" onSubmit={async (event) => {
      event.preventDefault();
      let target: string | null = null;
      if (language.trim()) {
        try { target = Intl.getCanonicalLocales(language.trim())[0]; }
        catch { setError(l('请输入有效的 BCP 47 语言标签', 'Enter a valid BCP 47 language tag')); return; }
      }
      setError('');
      setSubmitting(true);
      try {
        await onConfirm(target);
      } catch (submitError) {
        const message = submitError instanceof Error && submitError.message.trim()
          ? submitError.message
          : l('附加译版 PDF 失败，请重试。', 'Failed to attach translated PDF. Please try again.');
        setError(message);
      } finally {
        setSubmitting(false);
      }
    }}>
      <h2 id="attach-translated-language-title" className="text-lg font-semibold">
        {l('确认译版语言', 'Confirm Translated PDF Language')}
      </h2>
      <p className="mt-2 break-words text-sm text-[var(--pq-text-muted)]">{paperTitle} · {fileName}</p>
      <p className="mt-3 text-sm">
        {l('请确认所选 PDF 的实际语言。', 'Confirm the actual language of the selected PDF.')}
      </p>
      <label htmlFor={presetSelectId} className="mt-3 block text-xs font-medium text-[var(--pq-text-muted)]">
        {l('常用语言', 'Common language')}
      </label>
      <select
        id={presetSelectId}
        aria-label={l('常用语言', 'Common language')}
        value={LANGUAGES.includes(language) ? language : ''}
        onChange={(event) => { setLanguage(event.target.value); setError(''); }}
        className="pq-input mt-1 w-full px-3 py-2 text-[13px]"
      >
        <option value="">{l('暂不设置 / 自定义', 'Unset / Custom')}</option>
        <option value="zh-CN">{l('简体中文 (zh-CN)', 'Simplified Chinese (zh-CN)')}</option>
        <option value="zh-TW">{l('繁体中文 (zh-TW)', 'Traditional Chinese (zh-TW)')}</option>
        <option value="en">{l('英语 (en)', 'English (en)')}</option>
        <option value="ja">{l('日语 (ja)', 'Japanese (ja)')}</option>
        <option value="de">{l('德语 (de)', 'German (de)')}</option>
        <option value="fr">{l('法语 (fr)', 'French (fr)')}</option>
        <option value="es">{l('西班牙语 (es)', 'Spanish (es)')}</option>
        <option value="ko">{l('韩语 (ko)', 'Korean (ko)')}</option>
      </select>
      <label htmlFor={customInputId} className="mt-2.5 block text-xs font-medium text-[var(--pq-text-muted)]">
        {l('自定义 BCP 47 语言标签', 'Custom BCP 47 language tag')}
      </label>
      <input
        id={customInputId}
        aria-label={l('自定义 BCP 47 语言标签', 'Custom BCP 47 language tag')}
        value={language}
        onChange={(event) => { setLanguage(event.target.value); setError(''); }}
        placeholder={l('自定义 BCP 47，例如 pt-BR', 'Custom BCP 47, e.g. pt-BR')}
        className="pq-input mt-1 w-full px-3 py-2 text-[13px]"
      />
      {error ? <p role="alert" className="mt-2 text-sm text-[var(--pq-danger)]">{error}</p> : null}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" disabled={isBusy} onClick={onClose} className="pq-button px-4 py-2 text-sm">
          {l('取消', 'Cancel')}
        </button>
        <button type="submit" disabled={isBusy} className="pq-button-primary px-4 py-2 text-sm disabled:opacity-50">
          {isBusy ? l('处理中…', 'Processing…') : l('附加', 'Attach')}
        </button>
      </div>
    </form>
  </Dialog>;
}
