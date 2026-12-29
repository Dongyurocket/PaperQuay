import { Button } from '../../../ui/button';
import { useEffect, useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { canonicalizeBcp47Language } from '../metadataValidation';

interface Props {
  paperTitle: string;
  fileName: string;
  defaultLanguage?: string | null;
  busy?: boolean;
  replacing?: boolean;
  onClose: () => void;
  onConfirm: (language: string | null) => Promise<void> | void;
}

const LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'ja', 'de', 'fr', 'es', 'ko'];
const LANGUAGE_ALIASES: Record<string, string> = {
  chinese: 'zh-CN', 'simplified chinese': 'zh-CN', 'traditional chinese': 'zh-TW',
  english: 'en', japanese: 'ja', german: 'de', french: 'fr', spanish: 'es', korean: 'ko',
};

export default function TranslatedPdfLanguageConfirmDialog({ paperTitle, fileName, defaultLanguage = 'zh-CN', busy = false, replacing = false, onClose, onConfirm }: Props) {
  const l = useLocaleText();
  const presetSelectId = useId();
  const customInputId = useId();
  const [language, setLanguage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    const preset = LANGUAGE_ALIASES[defaultLanguage?.trim().toLowerCase() ?? ''] ?? defaultLanguage;
    setLanguage(canonicalizeBcp47Language(preset) ?? '');
  }, [defaultLanguage]);
  const isBusy = busy || submitting;
  const target = canonicalizeBcp47Language(language);
  const invalid = Boolean(language.trim() && !target);
  const actionLabel = replacing
    ? l('替换译版 PDF', 'Replace translated PDF')
    : l('附加', 'Attach');
  const busyLabel = replacing
    ? l('正在替换…', 'Replacing…')
    : l('处理中…', 'Processing…');
  const failureMessage = replacing
    ? l('替换译版 PDF 失败，请重试。', 'Failed to replace translated PDF. Please try again.')
    : l('附加译版 PDF 失败，请重试。', 'Failed to attach translated PDF. Please try again.');

  return <Dialog open onClose={() => { if (!isBusy) onClose(); }} size="md" dismissOnBackdrop={!isBusy} labelledBy="attach-translated-language-title">
    <form className="p-5" onSubmit={async (event) => {
      event.preventDefault();
      if (invalid || isBusy) return;
      setError('');
      setSubmitting(true);
      try {
        await onConfirm(target);
      } catch (submitError) {
        const message = submitError instanceof Error && submitError.message.trim()
          ? submitError.message
          : failureMessage;
        setError(message);
      } finally {
        setSubmitting(false);
      }
    }}>
      <h2 id="attach-translated-language-title" className="text-lg font-semibold">
        {replacing
          ? l('确认替换译版 PDF', 'Confirm translated PDF replacement')
          : l('确认译版语言', 'Confirm Translated PDF Language')}
      </h2>
      <p className="mt-2 break-words text-sm text-[var(--pq-text-muted)]">{paperTitle} · {fileName}</p>
      <p className="mt-3 text-sm">
        {replacing
          ? l('所选 PDF 将替换当前译版。请确认新文件的语言。', 'The selected PDF will replace the current translation. Confirm the language of the new file.')
          : l('请确认所选 PDF 的实际语言。', 'Confirm the actual language of the selected PDF.')}
      </p>
      <label htmlFor={presetSelectId} className="mt-3 block text-xs font-medium text-[var(--pq-text-muted)]">
        {l('常用语言', 'Common language')}
      </label>
      <select
        id={presetSelectId}
        disabled={isBusy}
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
        {l('自定义语言代码', 'Custom language code')}
      </label>
      <input
        id={customInputId}
        aria-invalid={invalid}
        disabled={isBusy}
        value={language}
        onChange={(event) => { setLanguage(event.target.value); setError(''); }}
        placeholder={l('例如 pt-BR', 'e.g. pt-BR')}
        className="pq-input mt-1 w-full px-3 py-2 text-[13px]"
      />
      {invalid && <p role="alert" className="mt-2 text-sm text-[var(--pq-danger)]">{l('请输入有效的语言代码，例如 zh-CN。', 'Enter a valid language code such as zh-CN.')}</p>}
      {error ? <p role="alert" className="mt-2 text-sm text-[var(--pq-danger)]">{error}</p> : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button size="sm" type="button" disabled={isBusy} onClick={onClose} className="text-sm">
          {l('取消', 'Cancel')}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={isBusy || invalid} className="text-sm">
          {isBusy ? busyLabel : actionLabel}
        </Button>
      </div>
    </form>
  </Dialog>;
}
