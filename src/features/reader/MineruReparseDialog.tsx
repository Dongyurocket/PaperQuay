import { useEffect, useState } from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';

import { useLocaleText } from '../../i18n/uiLanguage';
import { Dialog } from '../../ui/dialog';
import { SettingsSelect } from '../../app/settings/settingsPrimitives';
import type {
  MineruModelVersion,
  MineruOcrMode,
  MineruParseOverrides,
  UiLanguage,
} from '../../types/reader';
import type { MineruParseQualitySummary } from './parseQuality';
import { buildMineruLanguageOptions } from './readerShared';

export interface MineruReparseDialogProps {
  open: boolean;
  uiLanguage?: UiLanguage;
  defaultModelVersion?: MineruModelVersion;
  defaultLanguage?: string;
  defaultOcrMode?: MineruOcrMode;
  qualitySummary?: MineruParseQualitySummary | null;
  lastParseMeta?: {
    modelVersion?: MineruModelVersion;
    language?: string;
    usedOcr?: boolean;
    mineruOcrEnable?: boolean;
    mineruVersion?: string;
  } | null;
  onConfirm: (overrides: MineruParseOverrides) => void | Promise<void>;
  onClose: () => void;
}

export function MineruReparseDialog({
  open,
  uiLanguage = 'zh-CN',
  defaultModelVersion = 'vlm',
  defaultLanguage = 'auto',
  defaultOcrMode = 'auto',
  qualitySummary = null,
  lastParseMeta = null,
  onConfirm,
  onClose,
}: MineruReparseDialogProps) {
  const l = useLocaleText();
  const [modelVersion, setModelVersion] = useState<MineruModelVersion>(defaultModelVersion);
  const [language, setLanguage] = useState<string>(defaultLanguage);
  const [ocrMode, setOcrMode] = useState<MineruOcrMode>(defaultOcrMode);

  useEffect(() => {
    if (!open) return;
    setModelVersion(defaultModelVersion);
    setLanguage(defaultLanguage);
    setOcrMode(defaultOcrMode);
  }, [open, defaultModelVersion, defaultLanguage, defaultOcrMode]);

  if (!open) {
    return null;
  }

  const languageOptions = buildMineruLanguageOptions(uiLanguage);
  const residualCount = (qualitySummary?.fffdRemaining ?? 0) + (qualitySummary?.exoticCmapCount ?? 0);
  const recommendForceOcr = residualCount > 0
    && (lastParseMeta?.mineruOcrEnable === false || lastParseMeta?.usedOcr === false);

  return (
    <Dialog open={open} onClose={onClose} size="md">
      <div className="flex items-center justify-between border-b border-[var(--pq-border)] px-5 py-3.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--pq-text)]">
          <RefreshCw className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />
          <span>{l('重新识别文档（MinerU）', 'Re-parse Document (MinerU)')}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={l('关闭', 'Close')}
          className="rounded-lg p-1 text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-4 px-5 py-4">
        {recommendForceOcr ? (
          <div role="status" className="flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--pq-warning)_30%,transparent)] bg-[var(--pq-warning-bg)] p-3 text-xs text-[var(--pq-warning)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="leading-5">
              {l(
                `上次使用 ${lastParseMeta?.modelVersion ?? 'VLM'} 普通模式（OCR 关闭）后仍有 ${residualCount} 处乱码。建议本次选择「强制 OCR」，避免重复生成相同结果。`,
                `The last ${lastParseMeta?.modelVersion ?? 'VLM'} parse ran with OCR disabled and left ${residualCount} text defects. Choose Force OCR to avoid repeating the same result.`,
              )}
            </p>
          </div>
        ) : null}
        <p className="text-xs leading-5 text-[var(--pq-text-muted)]">
          {l(
            '将忽略解析缓存，重新上传 PDF 并消耗解析额度。以下参数仅覆盖本次识别任务，不会修改全局默认设置。',
            'This ignores the parse cache, uploads the PDF again, and consumes parsing quota. The options below apply only to this run and do not change global defaults.',
          )}
        </p>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
              {l('解析模型', 'Model Version')}
            </span>
            <SettingsSelect
              value={modelVersion}
              onChange={(event) => setModelVersion(event.target.value as MineruModelVersion)}
            >
              <option value="vlm">{l('VLM（推荐）', 'VLM (Recommended)')}</option>
              <option value="pipeline">{l('Pipeline（传统流水线）', 'Pipeline')}</option>
            </SettingsSelect>
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
              {l('识别语言', 'Language')}
            </span>
            <SettingsSelect
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
            >
              {languageOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </SettingsSelect>
          </label>

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
              {l('OCR 策略', 'OCR Mode')}
            </span>
            <SettingsSelect
              value={ocrMode}
              onChange={(event) => setOcrMode(event.target.value as MineruOcrMode)}
            >
              <option value="auto">{l('自动兜底', 'Auto Fallback')}</option>
              <option value="force">{l('强制 OCR', 'Force OCR')}</option>
            </SettingsSelect>
          </label>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-[var(--pq-border)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3.5 py-1.5 text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
        >
          {l('取消', 'Cancel')}
        </button>
        <button
          type="button"
          onClick={() => {
            onClose();
            void onConfirm({ modelVersion, language, ocrMode });
          }}
          className="rounded-xl bg-[var(--pq-accent-button-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--pq-accent-button-text)] transition hover:bg-[var(--pq-accent-button-bg-hover)]"
        >
          {l('开始重新识别', 'Start Re-parse')}
        </button>
      </div>
    </Dialog>
  );
}
