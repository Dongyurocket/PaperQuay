import { Button, IconButton } from '../../ui/button';
import { useState, useEffect, useMemo } from 'react';
import { BlockVisualRepairSession } from './BlockVisualRepairSession';
import { Sparkles, RefreshCw, Check, RotateCcw, X, Bot, AlertCircle, Pencil, Trash2, Square } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

import { useLocaleText } from '../../i18n/uiLanguage';
import { getAvailableReparseModelPresets, reparseBlockWithAi } from '../../services/blockReparse';
import { confirmAction } from '../../ui/confirmHost';
import { Dialog } from '../../ui/dialog';
import type { PdfSource, PositionedMineruBlock, QaModelPreset } from '../../types/reader';
import { createRehypeKatexOptions, remarkPreprocessKatex } from '../../utils/katexConfig';
import { normalizeMarkdownMath, remarkFixGluedLatex, remarkSuperscriptPlugin } from '../../utils/markdown';
import { isValidBBox } from '../../utils/bbox';
import { DEFAULT_AI_CROP_QUALITY, getPdfBlockCropDataUrl } from '../pdf/pdfBlockCrop';

type BlockEditorTab = 'manual' | 'ai';

interface BlockReparseModalProps {
  block: PositionedMineruBlock;
  pdfSource?: PdfSource;
  /** MinerU 原始识别文本，作为 AI 重析的参考，不包含用户编辑。 */
  initialText: string;
  /** 当前生效文本（已包含用户编辑），作为手动编辑区的初始值。缺省等于 initialText。 */
  currentText?: string;
  initialTab?: BlockEditorTab;
  hasCustomOverride?: boolean;
  storageReady: boolean;
  storageError?: string;
  onApply: (markdown: string) => Promise<void>;
  onReset?: () => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

function useRepairSessionSnapshot(session: BlockVisualRepairSession) {
  const [snapshot, setSnapshot] = useState(() => session.getSnapshot());

  useEffect(() => session.subscribe(() => {
    setSnapshot(session.getSnapshot());
  }), [session]);

  return snapshot;
}

export function BlockReparseModal({
  block, pdfSource, initialText, currentText = initialText, initialTab = 'manual',
  hasCustomOverride = false, storageReady, storageError, onApply, onReset, onDelete, onClose,
}: BlockReparseModalProps) {
  const l = useLocaleText();
  const [tab, setTab] = useState<BlockEditorTab>(initialTab);
  const [session] = useState(() => new BlockVisualRepairSession(initialText, currentText));
  const { draft, phase, crop, preview, failure } = useRepairSessionSnapshot(session);
  const loading = phase === 'recognizing';
  const saving = phase === 'saving';
  const reparsedResult = preview?.after;
  const resultSource = preview?.source;
  const [draftTab, setDraftTab] = useState<'edit' | 'preview'>('edit');
  const [availablePresets, setAvailablePresets] = useState<QaModelPreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const [presetError, setPresetError] = useState('');
  const guidance = {
    save: l('保存编辑失败：', 'Could not save the edit: '),
    restore: l('恢复原始识别失败：', 'Could not restore the original result: '),
    delete: l('删除识别块失败：', 'Could not delete the block: '),
    image: l('图片识别失败。请检查视觉配置，或选择文本模型手动重试。', 'Image recognition failed. Check vision settings or select a text model and retry manually. '),
    text: l('文本修复失败：', 'Text repair failed: '),
    empty: l('模型返回了空内容，请检查模型后重试。', 'The model returned empty text. Check the model and retry.'),
  };
  const error = failure ? guidance[failure.action] + failure.message : presetError;
  const [viewTab, setViewTab] = useState<'preview' | 'source'>('preview');
  const selectedPreset = availablePresets.find((preset) => preset.id === selectedPresetId);
  const visionEnabled = selectedPreset?.supportsVision === true;
  const hasGeometry = Boolean(pdfSource && isValidBBox(block.bbox));
  const imageDataUrl = visionEnabled && hasGeometry && crop.status === 'ready' ? crop.dataUrl : undefined;
  const preparingImage = visionEnabled && hasGeometry && crop.status === 'loading';
  const busy = loading || saving;
  const rehypeKatexOptions = useMemo(() => createRehypeKatexOptions(), []);
  const dirty = session.dirty;

  useEffect(() => {
    let disposed = false;
    void getAvailableReparseModelPresets().then((presets) => {
      if (disposed) return;
      setAvailablePresets(presets);
      setSelectedPresetId((presets.find((preset) => preset.supportsVision === true) || presets[0])?.id || '');
    }).catch((reason) => {
      if (!disposed) setPresetError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { disposed = true; };
  }, []);

  useEffect(() => () => session.dispose(), [session]);

  useEffect(() => {
    void session.prepareCrop(visionEnabled && pdfSource && isValidBBox(block.bbox)
      ? (signal) => getPdfBlockCropDataUrl(pdfSource, block, {
        mode: 'ai',
        format: 'webp',
        quality: DEFAULT_AI_CROP_QUALITY,
        blockType: block.type,
        scaleByBlockType: true,
        signal,
      })
      : undefined);
  }, [session, pdfSource, block, visionEnabled]);

  const handleStopReparse = () => session.stop();

  const handleStartReparse = async () => {
    if (!selectedPreset) return;
    const completed = await session.recognize({
      presetId: selectedPreset.id, vision: visionEnabled, prompt: customPrompt, blockType: block.type,
    }, reparseBlockWithAi);
    if (completed) {
      setDraftTab('edit');
      setTab('manual');
    }
  };

  const handleSave = async () => {
    if (await session.persist('save', storageReady, onApply)) onClose();
  };

  const handleRestore = async () => {
    if (await session.persist('restore', storageReady, onReset)) onClose();
  };

  const handleDelete = async () => {
    if (busy || !storageReady || !onDelete) return;

    const confirmed = await confirmAction({
      title: l('删除这个识别块？', 'Delete this recognized block?'),
      description: l(
        '该块会从阅读、翻译和重新索引中排除，原始解析文件不会被修改。之后可以在右侧工具栏的「识别结果」列表里恢复。',
        'The block will be excluded from reading, translation and re-indexing. The original parse file is not modified, and the block can be restored from the "Recognition results" list in the toolbar.',
      ),
      confirmLabel: l('删除此块', 'Delete Block'),
      danger: true,
    });

    if (confirmed && await session.persist('delete', storageReady, onDelete)) onClose();
  };

  const normalizedPreview = useMemo(() => normalizeMarkdownMath(draft, { skipOcrHeuristics: true }), [draft]);
  const inputNotice = preparingImage
    ? l('正在准备原 PDF 区块切片…', 'Preparing the original PDF crop…')
    : imageDataUrl
      ? l('将发送下方 PDF 切片和参考 OCR 文本，自动保留段落、表格与公式结构。', 'The PDF crop and reference OCR text will be sent, preserving paragraphs, tables and equations automatically.')
      : !visionEnabled
        ? l('仅文本修复：所选模型未标记支持视觉，不会发送图片。可在模型设置中核对视觉能力。', 'Text repair only: the selected model is not marked as vision capable. No image will be sent. Check vision support in model settings.')
        : !hasGeometry
          ? l('仅文本修复：该区块缺少原 PDF 或位置坐标，无法获取切片。', 'Text repair only: the PDF or its block coordinates are missing.')
          : l('仅文本修复：PDF 切片生成失败。尚未发送模型请求，可修复 PDF 来源后重新打开，或手动开始文本修复。', 'Text repair only: the PDF crop could not be created. No model request has been sent. Fix the PDF source and reopen, or start text repair manually.');

  const requestClose = () => {
    if (saving) return;
    if (loading) {
      handleStopReparse();
    }
    onClose();
  };

  return (
    <Dialog
      open
      onClose={requestClose}
      overlay="soft"
      dismissOnBackdrop={false}
      size="lg"
      labelledBy="pq-block-reparse-title"
      className="flex max-h-[90vh] flex-col bg-[var(--pq-surface-1)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--pq-border)] px-5 py-4">
        <div>
          <h3 id="pq-block-reparse-title" className="flex items-center gap-2 text-sm font-semibold text-[var(--pq-text)] dark:text-[var(--pq-text)]">
            <Pencil className="h-4 w-4" />
            {l('编辑识别结果', 'Edit Recognized Content')}
            {hasCustomOverride ? (
              <span className="rounded-full bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]">
                {l('已编辑', 'Edited')}
              </span>
            ) : null}
          </h3>
          <p className="text-xs text-[var(--pq-text-faint)]">{l(`第 ${block.pageIndex + 1} 页 · 块 ${block.blockIndex + 1}`, `Page ${block.pageIndex + 1} · Block ${block.blockIndex + 1}`)}</p>
        </div>
        <IconButton size="sm" onClick={requestClose} disabled={saving} aria-label={l('关闭', 'Close')} className="text-[var(--pq-text-faint)] disabled:opacity-40"><X className="h-4 w-4 shrink-0" /></IconButton>
      </div>

      <div className="flex items-center gap-1 border-b border-[var(--pq-border)] px-5 py-2 text-xs">
        <Button size="sm"
          onClick={() => setTab('manual')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${tab === 'manual' ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]' : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]'}`}
        >
          <Pencil className="h-3.5 w-3.5" />
          {l('手动编辑', 'Manual edit')}
        </Button>
        <Button size="sm"
          onClick={() => setTab('ai')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${tab === 'ai' ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]' : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]'}`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          {l('AI 重析', 'AI Re-parse')}
        </Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {!storageReady && !loading ? (
          <div role="status" className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3 text-xs text-[var(--pq-text-muted)]">
            {l(
              '编辑存储尚未就绪，请稍后重试；若持续出现，请检查应用的 MinerU 缓存目录设置。',
              'Edit storage is not ready yet. Retry shortly; if it persists, check the MinerU cache directory in Settings.',
            )}
          </div>
        ) : null}
        {tab === 'manual' ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--pq-text-muted)]">
              <span>{l('直接修改识别的 Markdown 文本，支持表格与 LaTeX 公式。', 'Edit the recognized Markdown directly; tables and LaTeX are supported.')}</span>
              <div className="flex gap-1 rounded-lg border border-[var(--pq-border)] p-0.5">
                <Button size="sm" onClick={() => setDraftTab('edit')} className={`rounded-md px-2 py-0.5 ${draftTab === 'edit' ? 'bg-[var(--pq-accent-bg)] font-semibold text-[var(--pq-accent)]' : ''}`}>{l('编辑', 'Edit')}</Button>
                <Button size="sm" onClick={() => setDraftTab('preview')} className={`rounded-md px-2 py-0.5 ${draftTab === 'preview' ? 'bg-[var(--pq-accent-bg)] font-semibold text-[var(--pq-accent)]' : ''}`}>{l('预览', 'Preview')}</Button>
              </div>
            </div>
            {draftTab === 'edit' ? (
              <textarea
                value={draft}
                onChange={(event) => session.edit(event.target.value)}
                disabled={busy}
                spellCheck={false}
                rows={16}
                aria-label={l('识别结果 Markdown', 'Recognized Markdown')}
                className="pq-input min-h-[18rem] w-full resize-y rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 font-mono text-[12px] leading-5 text-[var(--pq-text)] focus:border-[color-mix(in_srgb,var(--pq-accent)_45%,transparent)] disabled:opacity-60 dark:bg-[var(--pq-surface-2)]"
              />
            ) : (
              <div className="max-h-[26rem] min-h-[18rem] overflow-auto rounded-xl border border-[var(--pq-border)] p-3">
                <div className="prose prose-slate max-w-none text-xs dark:prose-invert [&_table]:w-full [&_th]:border [&_th]:p-1.5 [&_td]:border [&_td]:p-1.5">
                  <ReactMarkdown
                    remarkPlugins={[
                      [remarkGfm, { singleTilde: false }],
                      remarkMath,
                      remarkFixGluedLatex,
                      remarkPreprocessKatex,
                      remarkSuperscriptPlugin,
                    ]}
                    rehypePlugins={[[rehypeKatex, rehypeKatexOptions]]}
                  >
                    {normalizedPreview}
                  </ReactMarkdown>
                </div>
              </div>
            )}
            <p className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
              {l(
                '编辑只改变阅读与索引使用的文本，不改写 MinerU 原始解析文件；重新索引后新文本进入知识库检索。',
                'Edits change the text used for reading and indexing only; the original MinerU parse file is untouched. The new text enters knowledge-base search after re-indexing.',
              )}
            </p>
          </div>
        ) : (
          <>
            <label className="block space-y-1.5 text-xs font-medium text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
              <span className="flex items-center gap-1.5"><Bot className="h-3.5 w-3.5" />{l('选择 AI 大模型', 'Select AI Model')}</span>
              <select value={selectedPresetId} disabled={busy} onChange={(event) => setSelectedPresetId(event.target.value)} className="pq-input w-full rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 dark:bg-[var(--pq-surface-2)]">
                {!availablePresets.length && <option value="">{l('请先在设置中配置 AI 模型', 'Configure an AI model in settings')}</option>}
                {availablePresets.map((preset) => <option key={preset.id} value={preset.id}>{preset.label || preset.model} · {preset.supportsVision ? l('视觉', 'Vision') : l('文本', 'Text')}</option>)}
              </select>
            </label>
            <div role="status" className="rounded-xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] p-3 text-xs text-[var(--pq-accent)] ">{inputNotice}</div>
            {imageDataUrl && <img src={imageDataUrl} alt={l('将发送给模型的原 PDF 区块切片', 'Original PDF crop to send to the model')} className="max-h-52 w-full rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] object-contain" />}
            <label className="block space-y-1.5 text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
              <span>{l('补充要求（可选）', 'Additional instructions (optional)')}</span>
              <input value={customPrompt} disabled={busy} onChange={(event) => setCustomPrompt(event.target.value)} placeholder={l('例如：删除页眉页脚，保留公式编号与单位', 'e.g. Remove running headers, keep equation numbers and units')} className="w-full rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 dark:bg-[var(--pq-surface-2)]" />
            </label>
            <details className="rounded-xl border border-[var(--pq-border)] p-2.5 text-xs">
              <summary className="cursor-pointer text-[var(--pq-text-muted)]">{l('参考 OCR 文本', 'Reference OCR text')} ({initialText.length})</summary>
              <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap text-[11px] text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">{initialText || l('无参考文字，将依据图片识别。', 'No reference text; recognition will use the image.')}</pre>
            </details>
            {reparsedResult && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[var(--pq-success)]">{resultSource === 'image' ? l('图片重析结果', 'Image re-parse result') : l('文本修复结果', 'Text repair result')}</span>
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => setViewTab('preview')} className={viewTab === 'preview' ? 'font-bold' : ''}>{l('预览', 'Preview')}</Button>
                    <Button size="sm" onClick={() => setViewTab('source')} className={viewTab === 'source' ? 'font-bold' : ''}>{l('Markdown 原文', 'Markdown source')}</Button>
                  </div>
                </div>
                <details className="text-xs text-[var(--pq-text-muted)]">
                  <summary className="cursor-pointer">{l('对比修改前后', 'Compare changes')}</summary>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <strong>{l('修改前', 'Before')}</strong>
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
                        {preview.diff.prefix}<del className="text-[var(--pq-danger)]">{preview.diff.removed}</del>{preview.diff.suffix}
                      </pre>
                    </div>
                    <div>
                      <strong>{l('修改后', 'After')}</strong>
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
                        {preview.diff.prefix}<ins className="text-[var(--pq-success)]">{preview.diff.added}</ins>{preview.diff.suffix}
                      </pre>
                    </div>
                  </div>
                </details>
                <div className="max-h-60 overflow-auto rounded-xl border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] p-3 ">
                  {viewTab === 'preview' ? <div className="prose prose-slate max-w-none text-xs dark:prose-invert [&_table]:w-full [&_th]:border [&_th]:p-1.5 [&_td]:border [&_td]:p-1.5">
                    <ReactMarkdown
                      remarkPlugins={[
                        [remarkGfm, { singleTilde: false }],
                        remarkMath,
                        remarkFixGluedLatex,
                        remarkPreprocessKatex,
                        remarkSuperscriptPlugin,
                      ]}
                      rehypePlugins={[[rehypeKatex, rehypeKatexOptions]]}
                    >
                      {normalizeMarkdownMath(reparsedResult, { skipOcrHeuristics: true })}
                    </ReactMarkdown>
                  </div> : <pre className="whitespace-pre-wrap font-mono text-[11px]">{reparsedResult}</pre>}
                </div>
                <p className="text-[11px] text-[var(--pq-text-faint)]">{l('结果已填入编辑区，可继续手动调整后保存。', 'The result is in the editor; adjust it manually before saving.')}</p>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={busy || preparingImage || !selectedPreset || (!initialText.trim() && !imageDataUrl)} onClick={handleStartReparse} className="inline-flex items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-3 py-2 text-xs font-medium text-[var(--pq-accent)] disabled:opacity-40 ">
                {loading ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                {loading ? l('大模型正在处理…', 'Processing…') : imageDataUrl ? l('开始重新识别', 'Start re-parse') : l('开始文本修复', 'Start text repair')}
              </Button>
              {loading ? (
                <Button size="sm"
                  onClick={handleStopReparse}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_35%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs font-medium text-[var(--pq-danger)]"
                >
                  <Square className="h-3 w-3" />
                  {l('停止识别', 'Stop recognition')}
                </Button>
              ) : null}
            </div>
          </>
        )}

        {(error || storageError) && <div role="alert" className="flex gap-2 whitespace-pre-wrap rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] p-3 text-xs text-[var(--pq-danger)] "><AlertCircle className="h-4 w-4 shrink-0" /><span>{error || storageError}</span></div>}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] px-5 py-3.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {hasCustomOverride && onReset && (
            <Button size="sm" disabled={busy || !storageReady} onClick={handleRestore} className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 disabled:opacity-40">
              <RotateCcw className="h-3.5 w-3.5" />{l('恢复原始识别', 'Restore original')}
            </Button>
          )}
          {onDelete && (
            <Button size="sm" disabled={busy || !storageReady} onClick={handleDelete} className="inline-flex items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_35%,transparent)] px-3 py-1.5 text-[var(--pq-danger)] disabled:opacity-40">
              <Trash2 className="h-3.5 w-3.5" />{l('删除此块', 'Delete block')}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={requestClose} disabled={saving} className="px-3 py-1.5 disabled:opacity-40">{l('取消', 'Cancel')}</Button>
          <Button size="sm" variant="primary" disabled={busy || !storageReady || !draft.trim() || !dirty} onClick={handleSave} className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--pq-accent-button-bg)] px-3 py-1.5 text-[var(--pq-accent-button-text)] disabled:opacity-40">
            {saving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            {saving ? l('保存中…', 'Saving…') : l('保存并应用', 'Save and apply')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
