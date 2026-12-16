import { useId, useMemo, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { LiteraturePaper, TranslatedPdfLanguageChange } from '../../../types/library';
import { Dialog } from '../../../ui/dialog';

export interface TranslatedPdfLanguageBatchEntry {
  paper: LiteraturePaper;
  attachmentId: string;
  fileName: string;
  language: string | null;
}

interface Props {
  entries: TranslatedPdfLanguageBatchEntry[];
  skippedCount: number;
  saving: boolean;
  onClose: () => void;
  onSave: (changes: TranslatedPdfLanguageChange[]) => Promise<void>;
}

const COMMON_LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'ja', 'de', 'fr', 'es', 'ko'];
const isUnknown = (value: string | null) => !value || ['und', 'unknown', 'undefined'].includes(value.toLowerCase());

export default function TranslatedPdfLanguageBatchDialog({ entries, skippedCount, saving, onClose, onSave }: Props) {
  const l = useLocaleText();
  const clearCheckboxId = useId();
  const presetSelectId = useId();
  const bcpInputId = useId();
  const [selectedIds, setSelectedIds] = useState(() => new Set(entries.filter((entry) => isUnknown(entry.language)).map((entry) => entry.attachmentId)));
  const [language, setLanguage] = useState('zh-CN');
  const [clear, setClear] = useState(false);
  const [error, setError] = useState('');
  const selected = useMemo(() => entries.filter((entry) => selectedIds.has(entry.attachmentId)), [entries, selectedIds]);
  let normalizedLanguage = '';
  if (!clear) {
    try { normalizedLanguage = Intl.getCanonicalLocales(language.trim())[0] ?? ''; }
    catch { normalizedLanguage = ''; }
  }
  const actualChanges = selected.filter((entry) => clear
    ? entry.language !== null
    : !normalizedLanguage || entry.language !== normalizedLanguage).length;
  const selectedPaperCount = new Set(entries.map((entry) => entry.paper.id)).size;

  return <Dialog open onClose={() => { if (!saving) onClose(); }} size="xl" dismissOnBackdrop={!saving} labelledBy="translated-language-batch-title">
    <div className="p-5">
      <h2 id="translated-language-batch-title" className="text-lg font-semibold">
        {l('设置译版语言', 'Set Translated PDF Language')}
      </h2>
      <p className="mt-2 text-sm text-[var(--pq-text-muted)]">
        {l(
          `已选文献 ${selectedPaperCount} 篇 · 译版附件 ${entries.length} 个 · 实际变更 ${actualChanges} 项 · 跳过 ${skippedCount} 篇（无译版）`,
          `${selectedPaperCount} papers selected · ${entries.length} translated attachments · ${actualChanges} changes · ${skippedCount} skipped (no translated PDF)`,
        )}
      </p>
      <div className="mt-4">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor={clearCheckboxId} className="flex items-center gap-2 text-sm">
            <input
              id={clearCheckboxId}
              type="checkbox"
              checked={clear}
              onChange={(event) => { setClear(event.target.checked); setError(''); }}
            />
            {l('清除语言', 'Clear language')}
          </label>
          <label htmlFor={presetSelectId} className="sr-only">
            {l('常用语言预设', 'Common language presets')}
          </label>
          <select
            id={presetSelectId}
            disabled={clear}
            value={COMMON_LANGUAGES.includes(language) ? language : ''}
            aria-label={l('常用语言预设', 'Common language presets')}
            onChange={(event) => { setLanguage(event.target.value); setError(''); }}
            className="pq-input px-3 py-2 text-[13px]"
          >
            <option value="">{l('自定义语言', 'Custom language')}</option>
            <option value="zh-CN">{l('简体中文 (zh-CN)', 'Simplified Chinese (zh-CN)')}</option>
            <option value="zh-TW">{l('繁体中文 (zh-TW)', 'Traditional Chinese (zh-TW)')}</option>
            <option value="en">{l('英语 (en)', 'English (en)')}</option>
            <option value="ja">{l('日语 (ja)', 'Japanese (ja)')}</option>
            <option value="de">{l('德语 (de)', 'German (de)')}</option>
            <option value="fr">{l('法语 (fr)', 'French (fr)')}</option>
            <option value="es">{l('西班牙语 (es)', 'Spanish (es)')}</option>
            <option value="ko">{l('韩语 (ko)', 'Korean (ko)')}</option>
          </select>
          <label htmlFor={bcpInputId} className="sr-only">
            {l('BCP 47 语言标签', 'BCP 47 language tag')}
          </label>
          <input
            id={bcpInputId}
            disabled={clear}
            value={language}
            onChange={(event) => { setLanguage(event.target.value); setError(''); }}
            aria-label={l('BCP 47 语言标签', 'BCP 47 language tag')}
            placeholder={l('例如 zh-CN 或 pt-BR', 'e.g. zh-CN or pt-BR')}
            className="pq-input min-w-32 flex-1 px-3 py-2 text-[13px]"
          />
        </div>
      </div>
      {error ? <p role="alert" className="mt-2 text-sm text-[var(--pq-danger)]">{error}</p> : null}
      <div className="mt-4 max-h-[50vh] overflow-auto rounded-lg border border-[var(--pq-border)]">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-[var(--pq-surface-2)]">
            <tr>
              <th className="p-2">{l('应用', 'Apply')}</th>
              <th className="p-2">{l('文献 / 附件', 'Paper / Attachment')}</th>
              <th className="p-2">{l('原值', 'Current')}</th>
              <th className="p-2">{l('保存后', 'After Save')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => <tr key={entry.attachmentId} className="border-t border-[var(--pq-border)]">
              <td className="p-2">
                <input
                  type="checkbox"
                  aria-label={l(`应用到 ${entry.paper.title}（${entry.fileName}）`, `Apply to ${entry.paper.title} (${entry.fileName})`)}
                  checked={selectedIds.has(entry.attachmentId)}
                  disabled={saving}
                  onChange={(event) => setSelectedIds((current) => {
                    const next = new Set(current);
                    if (event.target.checked) next.add(entry.attachmentId);
                    else next.delete(entry.attachmentId);
                    return next;
                  })}
                />
              </td>
              <td className="max-w-[28rem] p-2">
                <div className="truncate" title={entry.paper.title}>{entry.paper.title}</div>
                <div className="truncate text-[var(--pq-text-muted)]" title={entry.fileName}>{entry.fileName}</div>
              </td>
              <td className="p-2">
                {isUnknown(entry.language)
                  ? (entry.language
                    ? l(`语言待确认（原值 ${entry.language}）`, `Language pending (was ${entry.language})`)
                    : l('语言待确认（原值为空）', 'Language pending (empty)'))
                  : entry.language}
              </td>
              <td className="p-2">
                {clear ? l('语言待确认', 'Language pending') : normalizedLanguage || language}
              </td>
            </tr>)}
          </tbody>
        </table>
        {entries.length === 0 ? (
          <p className="p-4 text-sm text-[var(--pq-text-muted)]">
            {l('所选文献没有已登记的译版附件。', 'Selected papers have no registered translated PDF attachments.')}
          </p>
        ) : null}
      </div>
      {skippedCount > 0 ? (
        <p className="mt-2 text-xs text-[var(--pq-text-muted)]">
          {l(`${skippedCount} 篇文献没有译版附件，已跳过。`, `${skippedCount} papers have no translated PDF attachment and were skipped.`)}
        </p>
      ) : null}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={onClose} className="pq-button px-4 py-2 text-sm">
          {l('取消', 'Cancel')}
        </button>
        <button
          type="button"
          disabled={saving || actualChanges === 0}
          onClick={() => {
            if (actualChanges === 0) return;
            let target: string | null = null;
            if (!clear) {
              try { [target] = Intl.getCanonicalLocales(language.trim()); }
              catch { setError(l('请输入有效的 BCP 47 语言标签', 'Enter a valid BCP 47 language tag')); return; }
            }
            setError('');
            void Promise.resolve(onSave(selected.filter((entry) => entry.language !== target).map((entry) => ({
              paperId: entry.paper.id,
              attachmentId: entry.attachmentId,
              expectedLanguage: entry.language,
              language: target,
            })))).catch((saveError) => {
              const message = saveError instanceof Error && saveError.message.trim()
                ? saveError.message
                : l('批量更新译版语言失败，请重试。', 'Failed to update translated PDF languages. Please try again.');
              setError(message);
            });
          }}
          className="pq-button-primary px-4 py-2 text-sm disabled:opacity-50"
        >
          {saving
            ? l('保存中…', 'Saving…')
            : l(`保存 ${actualChanges} 项变更`, `Save ${actualChanges} change${actualChanges === 1 ? '' : 's'}`)}
        </button>
      </div>
    </div>
  </Dialog>;
}
