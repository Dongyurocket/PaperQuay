import { useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import {
  previewPdfLocators,
  savePdfLocator,
  type LocatorGeometryDiff,
  type LocatorReason,
  type LocatorRow,
} from '../../../services/pdfLocators';
import type { LiteraturePaper } from '../../../types/library';
import { Dialog } from '../../../ui/dialog';

const button = 'pq-button px-2 py-1 text-xs disabled:opacity-50';
const badge = 'inline-flex items-center rounded border px-1.5 py-0.5 text-xs';

export function PdfLocatorPanel({ paper }: { paper: LiteraturePaper }) {
  const l = useLocaleText();
  const [open, setOpen] = useState(false);
  if (!paper.sourceRevision && paper.attachments.length < 2) return null;
  return (
    <>
      <button type="button" className={button} onClick={() => setOpen(true)}>
        {l('复核摘录定位', 'Review excerpt locations')}
      </button>
      {open && <LocatorDialog key={paper.id + paper.updatedAt} paper={paper} close={() => setOpen(false)} />}
    </>
  );
}

function formatGeometryParts(
  diff: LocatorGeometryDiff,
  l: (zh: string, en: string) => string,
): string[] {
  const parts: string[] = [];
  if (diff.sizeMismatch && diff.anchorPageSize && diff.targetPageSize) {
    parts.push(
      l(
        `页面尺寸变化：${Math.round(diff.anchorPageSize[0])}×${Math.round(diff.anchorPageSize[1])} → ${Math.round(diff.targetPageSize[0])}×${Math.round(diff.targetPageSize[1])}`,
        `Page size changed: ${Math.round(diff.anchorPageSize[0])}×${Math.round(diff.anchorPageSize[1])} → ${Math.round(diff.targetPageSize[0])}×${Math.round(diff.targetPageSize[1])}`,
      ),
    );
  }
  if (diff.rotationMismatch) {
    parts.push(
      l(
        `页面旋转：${diff.targetRotation}°`,
        `Page rotation: ${diff.targetRotation}°`,
      ),
    );
  }
  if (diff.cropBoxMismatch && diff.targetCropBox) {
    parts.push(
      l(
        `裁剪框偏移：[${diff.targetCropBox.map((n) => Math.round(n)).join(', ')}]`,
        `CropBox offset: [${diff.targetCropBox.map((n) => Math.round(n)).join(', ')}]`,
      ),
    );
  }
  return parts;
}

function LocatorDialog({ paper, close }: { paper: LiteraturePaper; close: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [target, setTarget] = useState(paper.primaryAttachmentId ?? '');
  const [rows, setRows] = useState<LocatorRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const matchLabels = {
    exact: l('内容相同', 'Identical content'),
    unique: l('唯一文本匹配', 'Unique text match'),
    candidate: l('多候选 / 需复核', 'Candidates / review needed'),
    unresolved: l('需手动定位', 'Manual review required'),
  };

  const reasonLabels: Record<LocatorReason, string> = {
    'cross-page': l('跨页摘录', 'Cross-page excerpt'),
    'repeated-text': l('重复文本', 'Repeated text'),
    formula: l('含公式符号', 'Formula symbols'),
    'short-excerpt': l('摘录过短', 'Short excerpt'),
    'scan-no-text': l('扫描页无文本', 'Scanned page (no text)'),
    'bilingual-reflow': l('双语重排', 'Bilingual reflow'),
    'geometry-mismatch': l('页面几何变化', 'Page geometry mismatch'),
    'source-detached': l('原附件已解绑', 'Original source detached'),
  };

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : l('请重新预览', 'Refresh preview'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={close} size="lg" labelledBy={heading}>
      <div className="max-h-[80vh] space-y-3 overflow-auto p-4 text-sm">
        <div className="flex items-center justify-between">
          <h2 id={heading}>{l('复核摘录定位', 'Review excerpt locations')}</h2>
          <button type="button" className={button} onClick={close}>{l('关闭', 'Close')}</button>
        </div>
        <select
          aria-label={l('目标版本', 'Target version')}
          value={target}
          disabled={busy}
          className="pq-input w-full"
          onChange={(event) => {
            setTarget(event.target.value);
            setRows(null);
          }}
        >
          <option value="">{l('选择目标版本', 'Select target version')}</option>
          {paper.attachments.filter((item) => !item.missing).map((item) => (
            <option key={item.id} value={item.id}>{item.fileName}</option>
          ))}
        </select>
        <button
          type="button"
          className={button}
          disabled={busy || !target}
          onClick={() => void run(async () => setRows(await previewPdfLocators(paper.id, target)))}
        >
          {busy ? l('处理中…', 'Working…') : l('预览匹配', 'Preview matches')}
        </button>
        {error && <p role="alert">{error}</p>}
        {rows?.length === 0 && <p>{l('没有摘录锚点', 'No excerpt anchors')}</p>}
        {rows?.map((row) => {
          const save = (action: 'accept' | 'skip' | 'undo', page?: number) => void run(async () => {
            const saved = await savePdfLocator(paper.id, target, row, action, page);
            setRows((current) => (current ? current.map((item) => (
              item.noteId === row.noteId && item.anchorId === row.anchorId ? saved : item
            )) : current));
          });
          const matchCount = row.matchCount ?? row.choices.length;
          const reasons = row.reasons ?? [];
          const geometryNotes = row.geometryDiff?.mismatch ? formatGeometryParts(row.geometryDiff, l) : [];
          const targetSummary = row.mappedPage !== null
            ? (row.mappedPageLabel
              ? l(`第 ${row.mappedPage} 页（页标签 ${row.mappedPageLabel}）`, `Page ${row.mappedPage} (label ${row.mappedPageLabel})`)
              : l(`第 ${row.mappedPage} 页`, `Page ${row.mappedPage}`))
            : (row.skipped
              ? l('已跳过', 'Skipped')
              : matchLabels[row.match]);

          return (
            <section
              key={`${row.noteId}:${row.anchorId}`}
              className="space-y-2 border-t py-3"
              data-locator-anchor={row.anchorId}
              data-locator-match={row.match}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  {row.originalName || l('旧版来源待确认', 'Unverified source')} · {row.originalPage ?? '?'} → {targetSummary}
                </span>
                {matchCount > 0 && (
                  <span className={badge} data-locator-match-count={matchCount}>
                    {l(`匹配 ${matchCount} 处`, `${matchCount} matches`)}
                  </span>
                )}
                {row.pageLabel && (
                  <span className={badge} data-locator-page-label={row.pageLabel}>
                    {l(`页标签 ${row.pageLabel}`, `Label ${row.pageLabel}`)}
                  </span>
                )}
              </div>

              {reasons.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-locator-reasons={reasons.join(',')}>
                  {reasons.map((reason) => (
                    <span key={reason} className={badge} data-locator-reason={reason}>
                      {reasonLabels[reason] ?? reason}
                    </span>
                  ))}
                </div>
              )}

              {geometryNotes.length > 0 && (
                <p className="text-xs" data-locator-geometry-diff="true">
                  {geometryNotes.join(' · ')}
                </p>
              )}

              <div className="grid gap-3 break-words sm:grid-cols-2">
                <blockquote>{row.excerpt}</blockquote>
                <div className="space-y-1.5">
                  {row.choices.length === 0 ? (
                    <p className="text-xs">
                      {l('未找到可靠文本匹配，请手动指定目标页码或跳过。', 'No reliable text match found. Select a page manually or skip.')}
                    </p>
                  ) : (
                    row.choices.map((choice, idx) => {
                      const labelSuffix = choice.pageLabel
                        ? l(`（页标签 ${choice.pageLabel}）`, ` (${choice.pageLabel})`)
                        : '';
                      const occSuffix = (choice.pageMatchCount ?? 1) > 1
                        ? ` #${(choice.occurrenceIndex ?? idx) + 1}`
                        : '';
                      return (
                        <p key={`${choice.pageNumber}-${choice.occurrenceIndex ?? idx}`} className="text-xs">
                          <button
                            type="button"
                            className={button}
                            disabled={busy}
                            onClick={() => save('accept', choice.pageNumber)}
                          >
                            {l(
                              `采用第 ${choice.pageNumber} 页${labelSuffix}${occSuffix}`,
                              `Use page ${choice.pageNumber}${labelSuffix}${occSuffix}`,
                            )}
                          </button>{' '}
                          <span>{choice.context}</span>
                        </p>
                      );
                    })
                  )}
                </div>
              </div>

              <form
                className="flex flex-wrap gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const pageValue = Number(new FormData(event.currentTarget).get('page'));
                  if (Number.isInteger(pageValue) && pageValue >= 1) {
                    save('accept', pageValue);
                  }
                }}
              >
                <input
                  key={row.token}
                  type="number"
                  name="page"
                  min={1}
                  max={row.pageCount && row.pageCount > 0 ? row.pageCount : undefined}
                  required
                  className="pq-input w-24"
                  aria-label={l('目标页码', 'Target page')}
                  defaultValue={row.mappedPage ?? ''}
                />
                <button type="submit" className={button} disabled={busy}>
                  {l('指定页码', 'Set page')}
                </button>
                <button type="button" className={button} disabled={busy} onClick={() => save('skip')}>
                  {l('跳过', 'Skip')}
                </button>
                {(row.mappedPage !== null || row.skipped) && (
                  <button type="button" className={button} disabled={busy} onClick={() => save('undo')}>
                    {l('撤销映射', 'Undo mapping')}
                  </button>
                )}
              </form>
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}
