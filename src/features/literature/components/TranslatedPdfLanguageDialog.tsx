import { getFileNameFromPath } from '../../../utils/text';
import { isSideBySideTranslatedAttachment } from '../../../utils/libraryPaper';
import { paperTranslatedPdfAttachment } from '../literatureUi';
import type { MetadataJobsState, TranslatedLanguageEditRequest } from '../hooks/useMetadataJobs';
import TranslatedPdfLanguageConfirmDialog from './TranslatedPdfLanguageConfirmDialog';
import { translatedLanguageLabel, translatedLayoutLabel } from '../../../utils/translatedPdfLabels';
import { Button } from '../../../ui/button';
import { useEffect, useRef, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { canonicalizeBcp47Language } from '../metadataValidation';

interface TranslatedPdfLanguageDialogProps {
  paperTitle: string;
  fileName: string;
  variant?: string | null;
  language: string | null;
  saving?: boolean;
  onClose: () => void;
  onSave: (language: string) => Promise<void> | void;
  onClear: () => Promise<void> | void;
}

const COMMON_LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'ja', 'de', 'fr', 'es', 'ko'];

function TranslatedPdfLanguageForm({
  paperTitle,
  fileName,
  variant,
  language,
  saving = false,
  onClose,
  onSave,
  onClear,
}: TranslatedPdfLanguageDialogProps) {
  const l = useLocaleText();
  const [draft, setDraft] = useState(language ?? '');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const busy = saving || submitting;

  useEffect(() => {
    setDraft(language ?? '');
    setError('');
  }, [language]);

  const submit = async () => {
    const nextLanguage = canonicalizeBcp47Language(draft);

    if (!nextLanguage) {
      setError(l('请输入有效的语言代码。', 'Enter a valid language code.'));
      return;
    }

    setSubmitting(true);
    setError('');

    try {
      await onSave(nextLanguage);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : l('更新失败', 'Update failed'));
    } finally {
      setSubmitting(false);
    }
  };

  const clear = async () => {
    setSubmitting(true);
    setError('');

    try {
      await onClear();
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : l('更新失败', 'Update failed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      size="md"
      dismissOnBackdrop={!busy}
      labelledBy="translated-language-title"
      className="!bg-[var(--pq-surface-1)]"
    >
      <form
        className="p-5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id="translated-language-title" className="text-base font-semibold text-[var(--pq-text)]">
          {l('设置译版语言', 'Set translated PDF language')}
        </h2>
        <p className="mt-2 break-words text-xs text-[var(--pq-text-muted)]">
          {paperTitle} · {fileName} · {translatedLanguageLabel(language, l)} · {translatedLayoutLabel(variant, l)}
        </p>
        <label htmlFor="translated-language-preset" className="mt-4 block text-xs font-medium text-[var(--pq-text)]">
          {l('语言代码', 'language code')}
        </label>
        <select
          id="translated-language-preset"
          value={COMMON_LANGUAGES.includes(draft) ? draft : ''}
          onChange={(event) => {
            setDraft(event.target.value);
            setError('');
          }}
          className="pq-input mt-1 w-full px-3 py-2 text-[13px]"
        >
          <option value="">{l('自定义 / 暂不设置', 'Custom / leave unset')}</option>
          <option value="zh-CN">{l('简体中文 (zh-CN)', 'Simplified Chinese (zh-CN)')}</option>
          <option value="zh-TW">{l('繁体中文 (zh-TW)', 'Traditional Chinese (zh-TW)')}</option>
          <option value="en">{l('英语 (en)', 'English (en)')}</option>
          <option value="ja">{l('日语 (ja)', 'Japanese (ja)')}</option>
          <option value="de">{l('德语 (de)', 'German (de)')}</option>
          <option value="fr">{l('法语 (fr)', 'French (fr)')}</option>
          <option value="es">{l('西班牙语 (es)', 'Spanish (es)')}</option>
          <option value="ko">{l('韩语 (ko)', 'Korean (ko)')}</option>
        </select>
        <input
          aria-label={l('自定义译版语言标签', 'Custom translated language tag')}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError('');
          }}
          placeholder={l('zh-CN、en、ja-JP…', 'zh-CN, en, ja-JP…')}
          className="pq-input mt-2 w-full px-3 py-2 text-[13px]"
        />
        {!error && draft.trim() && !canonicalizeBcp47Language(draft) && <p role="alert" className="text-xs text-[var(--pq-danger)]">{l('请输入有效的语言代码。', 'Enter a valid language code.')}</p>}
        {error ? <p role="alert" className="mt-2 text-xs text-[var(--pq-danger)]">{error}</p> : null}
        <div className="mt-5 flex flex-wrap justify-between gap-2">
          <Button size="sm"
            type="button"
            disabled={busy || language === null}
            onClick={() => void clear()} className="text-xs"
          >
            {l('清除语言', 'Clear language')}
          </Button>
          <div className="ml-auto flex gap-2">
            <Button size="sm" type="button" disabled={busy} onClick={onClose} className="text-xs">
              {l('取消', 'Cancel')}
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || !canonicalizeBcp47Language(draft)} className="text-xs">
              {busy ? l('保存中…', 'Saving…') : l('保存', 'Save')}
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

export default function TranslatedPdfLanguageDialogs({ active, demoMode, request, onHandled, jobs, storageDir, saving }: {
  active: boolean;
  demoMode: boolean;
  request?: TranslatedLanguageEditRequest | null;
  onHandled?: () => void;
  jobs: MetadataJobsState;
  storageDir?: string | null;
  saving: boolean;
}) {
  const { translatedPdfLanguageDraft, setTranslatedPdfLanguageDraft } = jobs;
  const replacingAttachment = jobs.translatedPdfAttachDraft
    ? paperTranslatedPdfAttachment(jobs.translatedPdfAttachDraft.paper, storageDir)?.attachment
    : null;
  const consumedEdit = useRef<TranslatedLanguageEditRequest | null>(null);
  useEffect(() => {
    if (!request) {
      consumedEdit.current = null;
      return;
    }
    if (!active || consumedEdit.current === request) return;
    consumedEdit.current = request;
    if (!demoMode) setTranslatedPdfLanguageDraft(request);
    onHandled?.();
  }, [active, demoMode, request, onHandled, setTranslatedPdfLanguageDraft]);
  const languageTarget = translatedPdfLanguageDraft?.paper.attachments.find(item =>
    item.kind === 'translated-pdf' && item.id === translatedPdfLanguageDraft.attachmentId);
  async function saveTranslatedLanguage(language: string | null) {
    if (!translatedPdfLanguageDraft || !languageTarget) return;
    await jobs.handleUpdateTranslatedPdfLanguage(translatedPdfLanguageDraft.paper, languageTarget.id, language);
    setTranslatedPdfLanguageDraft(null);
  }
  return (
    <>
      {translatedPdfLanguageDraft && languageTarget && <TranslatedPdfLanguageForm
        key={languageTarget.id}
        paperTitle={translatedPdfLanguageDraft.paper.title}
        fileName={languageTarget.fileName}
        variant={isSideBySideTranslatedAttachment(languageTarget) ? 'sbs' : 'standard'}
        language={languageTarget.language ?? null}
        saving={saving}
        onClose={() => setTranslatedPdfLanguageDraft(null)}
        onSave={saveTranslatedLanguage}
        onClear={() => saveTranslatedLanguage(null)}
      />}
      {jobs.translatedPdfAttachDraft ? <TranslatedPdfLanguageConfirmDialog
        replacing={Boolean(replacingAttachment)}
        paperTitle={jobs.translatedPdfAttachDraft.paper.title}
        fileName={getFileNameFromPath(jobs.translatedPdfAttachDraft.sourcePath)}
        defaultLanguage={replacingAttachment?.language ?? (replacingAttachment ? null : undefined)}
        busy={saving}
        onClose={() => jobs.setTranslatedPdfAttachDraft(null)}
        onConfirm={jobs.handleConfirmTranslatedPdfAttach}
      /> : null}
    </>
  );
}
