import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Languages } from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { listen } from '../../../platform/electron/event';
import {
  RETAINPDF_TRANSLATION_EVENT,
  cancelRetainPdfTranslation,
  downloadRetainPdfSideBySide,
  getRetainPdfStageActions,
  getRetainPdfStatus,
  getRetainPdfTranslation,
  retryRetainPdfStage,
  startRetainPdfTranslationOnce,
  type RetainPdfJob,
  type RetainPdfStatus,
  type RetainPdfStageActions,
  type RetainPdfTranslationEvent,
} from '../../../services/retainPdf';
import { Button } from '../../../ui/button';
import {
  deriveRetainPdfUiState,
  mapRetainPdfError,
  type RetainPdfErrorKind,
  type RetainPdfRunningStage,
  type RetainPdfUiState,
} from '../retainPdfUiState';

interface RetainPdfTranslationPanelProps {
  paperId: string;
  hasPdf: boolean;
  /** 当前文献实际挂载的标准主译版附件 id；用于识别已移除的旧 attached 记录。 */
  translatedAttachmentId?: string | null;
  /** 当前文献挂载的所有有效译版附件 id（含主译版与双栏 sbs），避免下载 sbs 导致状态误判。 */
  translatedAttachmentIds?: readonly string[];
  onChanged?: () => void;
}

type LocaleText = (zh: string, en: string) => string;

const ACTIVE_RETAINPDF_STATUSES = new Set([
  'starting',
  'uploading',
  'submitting',
  'queued',
  'running',
  'downloading',
  'attaching',
]);

function shouldAcceptRetainPdfEvent(
  currentJob: RetainPdfJob | null,
  incomingJob: RetainPdfJob,
): boolean {
  if (!currentJob) return true;
  if (currentJob.paperId !== incomingJob.paperId) return false;

  const currentRunToken = (currentJob.runToken ?? '').trim();
  const incomingRunToken = (incomingJob.runToken ?? '').trim();
  const currentActive = ACTIVE_RETAINPDF_STATUSES.has(currentJob.status);

  if (currentRunToken && incomingRunToken) {
    if (currentRunToken === incomingRunToken) return true;
    if (currentActive) {
      return incomingJob.createdAt > currentJob.createdAt;
    }
    return incomingJob.createdAt >= currentJob.createdAt;
  }

  const currentJobId = (currentJob.jobId ?? '').trim();
  const incomingJobId = (incomingJob.jobId ?? '').trim();
  if (currentActive && currentJobId && incomingJobId && currentJobId !== incomingJobId) {
    if (currentJob.status === 'submitting' && incomingJob.updatedAt >= currentJob.updatedAt) {
      return true;
    }
    return incomingJob.createdAt > currentJob.createdAt;
  }

  if (incomingJob.createdAt > 0 && currentJob.createdAt > 0 && incomingJob.createdAt < currentJob.createdAt) {
    return false;
  }

  return true;
}

/**
 * 文献详情里的 RetainPDF 译版状态卡。
 *
 * 自包含：只接收 paperId / hasPdf，挂载时通过 get_status + get_translation
 * 拉取一次，之后靠 RETAINPDF_TRANSLATION_EVENT 增量刷新，不轮询。
 * 错误一律经 mapRetainPdfError 归一后显示双语文案，不回显后端原文。
 */

function runningStageLabel(l: LocaleText, stage: RetainPdfRunningStage | null): string {
  switch (stage) {
    case 'starting':
      return l('正在启动 RetainPDF', 'Starting RetainPDF');
    case 'uploading':
      return l('正在上传 PDF', 'Uploading PDF');
    case 'submitting':
      return l('正在创建翻译任务', 'Creating translation job');
    case 'queued':
      return l('排队等待翻译', 'Queued for translation');
    case 'downloading':
      return l('正在下载译版 PDF', 'Downloading translated PDF');
    case 'attaching':
      return l('正在附加译版 PDF', 'Attaching translated PDF');
    case 'running':
    default:
      return l('正在翻译', 'Translating');
  }
}

function unavailableText(l: LocaleText, ui: RetainPdfUiState): string {
  switch (ui.unavailableReason) {
    case 'credentialEncrypted':
      return l('请在 PaperQuay 设置中填写 RetainPDF 服务密钥。', 'Enter the RetainPDF service key in PaperQuay settings.');
    case 'notInstalled':
      return l(
        '未检测到本机的 RetainPDF，安装后即可在此发起翻译。',
        'RetainPDF was not found on this computer. Install it to start translations here.',
      );
    case 'configMissing':
      return l(
        '尚未检测到 RetainPDF 配置，请先启动 RetainPDF 并完成 OCR 与翻译模型设置。',
        'No RetainPDF configuration found. Start RetainPDF and finish the OCR and translation model setup.',
      );
    case 'configIncomplete':
      return l(
        `RetainPDF 配置不完整：缺少 ${ui.missingConfig.join('、')}。请在 RetainPDF 设置中补齐。`,
        `RetainPDF setup is incomplete: ${ui.missingConfig.join(', ')} missing. Complete it in RetainPDF settings.`,
      );
    case 'missingPdf':
      return l('这篇文献没有可翻译的原始 PDF。', 'This paper has no original PDF to translate.');
    case 'statusUnknown':
    default:
      return l('无法读取 RetainPDF 状态。', 'Could not read RetainPDF status.');
  }
}

function actionErrorText(l: LocaleText, kind: RetainPdfErrorKind | null): string {
  switch (kind) {
    case 'credentialEncrypted':
      return l('请在 PaperQuay 设置中填写 RetainPDF 服务密钥。', 'Enter the RetainPDF service key in PaperQuay settings.');
    case 'notInstalled':
      return l('未检测到本机的 RetainPDF，请先安装后重试。', 'RetainPDF was not found. Install it and try again.');
    case 'configIncomplete':
      return l('RetainPDF 配置不完整，请先在 RetainPDF 中完成设置。', 'RetainPDF setup is incomplete. Finish it in RetainPDF settings.');
    case 'missingPdf':
      return l('这篇文献没有可翻译的原始 PDF。', 'This paper has no original PDF to translate.');
    case 'paperMissing':
      return l('文献不存在或已被删除。', 'The paper no longer exists.');
    case 'busy':
      return l('该文献已有翻译任务在进行。', 'A translation is already running for this paper.');
    case 'timeout':
      return l('翻译任务超时，请重试。', 'The translation timed out. Try again.');
    case 'canceled':
      return l('翻译任务已取消。', 'The translation was canceled.');
    case 'unknown':
    default:
      return l('操作失败，请稍后重试。', 'The action failed. Try again later.');
  }
}

export default function RetainPdfTranslationPanel({
  paperId,
  hasPdf,
  translatedAttachmentId,
  translatedAttachmentIds,
  onChanged,
}: RetainPdfTranslationPanelProps) {
  const l = useLocaleText();
  const [status, setStatus] = useState<RetainPdfStatus | null>(null);
  const [job, setJob] = useState<RetainPdfJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusFailed, setStatusFailed] = useState(false);
  const [busy, setBusy] = useState<'start' | 'cancel' | 'retry' | 'sideBySide' | null>(null);
  const [stageActionsState, setStageActionsState] = useState<{
    paperId: string;
    jobId: string;
    data: RetainPdfStageActions | null;
    failed: boolean;
  } | null>(null);
  const stageActionsRequestRef = useRef('');
  const stageActionsSeqRef = useRef(0);
  const [actionError, setActionError] = useState<RetainPdfErrorKind | null>(null);
  const requestRef = useRef(0);
  const statusRefreshRef = useRef(0);
  const eventVersionRef = useRef(0);
  const statusRef = useRef<RetainPdfStatus | null>(null);
  statusRef.current = status;
  const jobRef = useRef<RetainPdfJob | null>(null);
  jobRef.current = job;
  const updateJob = useCallback((nextJob: RetainPdfJob | null) => {
    jobRef.current = nextJob;
    setJob(nextJob);
  }, []);
  const sideBySideEventNotifiedRef = useRef(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const refreshStatusQuietly = useCallback(async () => {
    const refreshId = statusRefreshRef.current + 1;
    statusRefreshRef.current = refreshId;
    try {
      const nextStatus = await getRetainPdfStatus();
      if (statusRefreshRef.current !== refreshId) return;
      setStatus(nextStatus);
      setStatusFailed(false);
    } catch {
      // 静默刷新失败时保留现有状态，避免中断正在展示的任务卡片。
    }
  }, []);

  const load = useCallback(async () => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    const eventVersion = eventVersionRef.current;
    setLoading(true);
    setActionError(null);
    // 重新检测/切换文献时清掉上一轮操作态，避免旧请求的 busy 残留。
    setBusy(null);
    setStatus(null);
    updateJob(null);
    setStageActionsState(null);
    stageActionsRequestRef.current = '';
    stageActionsSeqRef.current += 1;

    const [statusResult, jobResult] = await Promise.allSettled([
      getRetainPdfStatus(),
      getRetainPdfTranslation(paperId),
    ]);
    if (requestRef.current !== requestId) return;

    if (statusResult.status === 'fulfilled') {
      setStatus(statusResult.value);
      setStatusFailed(false);
    } else {
      setStatusFailed(true);
    }

    // 优先使用单篇查询结果；失败或为空时回落到状态接口的 jobs 列表。
    // 请求期间已有实时事件到达时，事件比这次快照新，不能用旧快照覆盖。
    const statusJobs = statusResult.status === 'fulfilled' ? statusResult.value.jobs : [];
    if (eventVersionRef.current === eventVersion) {
      if (jobResult.status === 'fulfilled') {
        updateJob(jobResult.value ?? statusJobs.find((item) => item.paperId === paperId) ?? null);
      } else {
        updateJob(statusJobs.find((item) => item.paperId === paperId) ?? null);
      }
    }
    setLoading(false);
  }, [paperId, updateJob]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    requestRef.current += 1;
    statusRefreshRef.current += 1;
  }, []);

  // 同一文献的翻译事件直接更新状态；任务进入运行/完成/失败/取消时同步刷新
  // RetainPDF 服务状态（修复初始未启动时 status.running 滞留 false 隐藏重试按钮）。
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;

    listen<RetainPdfTranslationEvent>(RETAINPDF_TRANSLATION_EVENT, ({ payload }) => {
      const nextJob = payload?.job;
      if (!nextJob || nextJob.paperId !== paperId) return;
      if (!shouldAcceptRetainPdfEvent(jobRef.current, nextJob)) return;
      eventVersionRef.current += 1;
      updateJob(nextJob);
      setActionError(null);
      const transitionedToTerminal =
        payload.phase === 'attached' || payload.phase === 'failed' || payload.phase === 'canceled';
      const startedWhileStatusStopped =
        payload.phase === 'progress' && !statusRef.current?.running;
      if (transitionedToTerminal || startedWhileStatusStopped) {
        stageActionsRequestRef.current = '';
        void refreshStatusQuietly();
      }
      if (payload.phase === 'attached') {
        if (payload.variant === 'sbs') {
          sideBySideEventNotifiedRef.current = true;
        }
        onChangedRef.current?.();
      }
    })
      .then((nextUnsubscribe) => {
        if (disposed) nextUnsubscribe();
        else unsubscribe = nextUnsubscribe;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [paperId, refreshStatusQuietly, updateJob]);

  const ui = useMemo(
    () => deriveRetainPdfUiState({
      status,
      job,
      hasPdf,
      statusFailed,
      translatedAttachmentId,
      translatedAttachmentIds,
    }),
    [status, job, hasPdf, statusFailed, translatedAttachmentId, translatedAttachmentIds],
  );

  const serviceAvailable = Boolean(status?.running || status?.installed);

  useEffect(() => {
    const stablePhase = ui.phase === 'failed' || ui.phase === 'ready' || ui.phase === 'canceled';
    const currentJobId = job?.jobId ?? '';
    const key = `${paperId}:${currentJobId}:${ui.phase}:${status?.running ? 'running' : 'installed'}`;
    if (!serviceAvailable || !currentJobId || !stablePhase) {
      if (stageActionsState && (stageActionsState.paperId !== paperId || stageActionsState.jobId !== currentJobId)) {
        setStageActionsState(null);
      }
      return;
    }
    if (stageActionsRequestRef.current === key) return;
    stageActionsRequestRef.current = key;
    const seq = stageActionsSeqRef.current + 1;
    stageActionsSeqRef.current = seq;
    void Promise.resolve()
      .then(() => getRetainPdfStageActions(paperId))
      .then((data) => {
        if (stageActionsSeqRef.current !== seq) return;
        setStageActionsState({ paperId, jobId: currentJobId, data, failed: false });
      })
      .catch(() => {
        if (stageActionsSeqRef.current !== seq) return;
        setStageActionsState({ paperId, jobId: currentJobId, data: null, failed: true });
      });
  }, [job?.jobId, paperId, serviceAvailable, stageActionsState, status?.running, ui.phase]);

  const refreshJob = useCallback(async () => {
    try {
      updateJob(await getRetainPdfTranslation(paperId));
    } catch {
      // 刷新失败保留当前状态，错误已由 actionError 呈现。
    }
  }, [paperId, updateJob]);

  const handleStart = async () => {
    if (busy) return;
    setBusy('start');
    setActionError(null);

    try {
      updateJob(await startRetainPdfTranslationOnce(paperId));
      if (!statusRef.current?.running) {
        void refreshStatusQuietly();
      }
    } catch (error) {
      setActionError(mapRetainPdfError(error));
      void refreshJob();
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy('cancel');
    setActionError(null);

    try {
      updateJob(await cancelRetainPdfTranslation(paperId));
    } catch (error) {
      setActionError(mapRetainPdfError(error));
      void refreshJob();
    } finally {
      setBusy(null);
    }
  };

  const currentJobId = job?.jobId ?? '';
  const boundStageActions = (
    stageActionsState
    && stageActionsState.paperId === paperId
    && stageActionsState.jobId === currentJobId
  ) ? stageActionsState : null;

  const stageAvailable = (stage: string, createNewJob: boolean) => {
    if (!boundStageActions || boundStageActions.failed || boundStageActions.data?.available !== true) {
      // RetainPDF 已安装但尚未启动时，无法预先请求实时 stage-actions，但 retryStage 会自动拉起服务。
      return Boolean(status?.installed && !status?.running);
    }
    const values = boundStageActions.data?.stages;
    if (!Array.isArray(values)) return true;
    if (!values.length) return false;
    return values.some((item) => {
      if (typeof item === 'string') return item.includes(stage);
      if (!item || typeof item !== 'object') return false;
      const action = item as Record<string, unknown>;
      const actionStage = action.stage ?? action.name ?? action.action;
      if (actionStage !== stage) return false;
      if (action.can_retry === false || action.available === false || action.enabled === false) return false;
      if (typeof action.create_new_job === 'boolean') {
        return action.create_new_job === createNewJob;
      }
      const mode = typeof action.mode === 'string' ? action.mode.trim() : '';
      if (createNewJob) return true;
      if (stage === 'render') {
        return !mode || /in[_ -]?place|render/i.test(mode);
      }
      return /in[_ -]?place|render/i.test(mode);
    });
  };

  const handleRetryStage = async (request: {
    stage: 'ocr' | 'translation' | 'render';
    createNewJob: boolean;
    forceFullReprocess?: boolean;
    allowPartialExport?: boolean;
    bypassCache?: boolean;
    useCurrentSettings?: boolean;
  }) => {
    if (busy || !job?.jobId) return;
    setBusy('retry');
    setActionError(null);
    try {
      updateJob(await retryRetainPdfStage(paperId, request));
      stageActionsRequestRef.current = '';
      if (!statusRef.current?.running) {
        void refreshStatusQuietly();
      }
    } catch (error) {
      setActionError(mapRetainPdfError(error));
      void refreshJob();
    } finally {
      setBusy(null);
    }
  };

  const handleSideBySide = async () => {
    if (busy || !job?.jobId) return;
    setBusy('sideBySide');
    setActionError(null);
    sideBySideEventNotifiedRef.current = false;
    try {
      updateJob(await downloadRetainPdfSideBySide(paperId));
      if (!statusRef.current?.running) {
        void refreshStatusQuietly();
      }
      if (!sideBySideEventNotifiedRef.current) {
        onChangedRef.current?.();
      }
    } catch (error) {
      setActionError(mapRetainPdfError(error));
    } finally {
      sideBySideEventNotifiedRef.current = false;
      setBusy(null);
    }
  };

  const startLabel = busy === 'start'
    ? l('正在启动…', 'Starting…')
    : ui.phase === 'failed'
      ? l('重试', 'Retry')
      : ui.phase === 'canceled'
        ? l('重新开始', 'Start again')
        : ui.hasTranslatedPdf ? l('用 RetainPDF 重新生成', 'Regenerate with RetainPDF')
          : l('开始翻译', 'Start translation');
  const needsAttention = !loading && (ui.phase === 'running' || ui.phase === 'failed' ||
    Boolean(ui.pageCountMismatch || actionError) || ui.degraded || (ui.phase === 'unavailable' && !['notInstalled', 'missingPdf'].includes(ui.unavailableReason ?? '')));


  return (
    <details open={needsAttention}
      aria-label={l('RetainPDF 译版', 'RetainPDF translation')}
      className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2.5 text-xs"
    >
      <summary className="cursor-pointer text-[var(--pq-text)]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--pq-text)]">
          <Languages className="h-3.5 w-3.5 text-[var(--pq-text-faint)]" />
          {l('RetainPDF 排版译版', 'RetainPDF translated PDF')}
        </span>
        {ui.phase === 'running' && ui.percent !== null ? (
          <span className="shrink-0 tabular-nums text-[var(--pq-text-muted)]">{ui.percent}%</span>
        ) : null}
        {(ui.phase === 'ready' || ui.hasTranslatedPdf) && <span className="ms-2 text-[var(--pq-text-muted)]">{l('已有译版', 'Translated PDF attached')}</span>}
      </summary>

      {loading ? (
        <p role="status" className="mt-1.5 flex items-center gap-1.5 text-[var(--pq-text-muted)]">
          <span
            aria-hidden="true"
            className="h-3 w-3 shrink-0 animate-spin rounded-full border border-[var(--pq-border)] border-t-[var(--pq-accent)]"
          />
          {l('正在读取 RetainPDF 状态…', 'Reading RetainPDF status…')}
        </p>
      ) : (
        <>
          {ui.degraded ? (
            <p role="status" className="mt-1.5 text-[var(--pq-text-muted)]">
              {l('服务运行受限，仍可提交翻译。', 'Service is limited. You can still submit translations.')}
            </p>
          ) : null}
          {ui.phase === 'running' ? (
            <>
              <div className="mt-1.5 flex items-center gap-1.5 text-[var(--pq-text-muted)]">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 animate-spin rounded-full border border-[var(--pq-border)] border-t-[var(--pq-accent)]"
                />
                <span className="min-w-0 flex-1 truncate">{runningStageLabel(l, ui.runningStage)}</span>
              </div>
              <div
                className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--pq-bg-tertiary)]"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={ui.percent ?? undefined}
                aria-label={l('翻译进度', 'Translation progress')}
              >
                <div
                  className={[
                    'h-full rounded-full bg-[var(--pq-accent)]',
                    ui.percent === null ? 'w-1/3 animate-pulse' : 'transition-all duration-300',
                  ].join(' ')}
                  style={ui.percent === null ? undefined : { width: `${ui.percent}%` }}
                />
              </div>
            </>
          ) : null}

          {ui.phase === 'idle' ? (
            <p className="mt-1.5 text-[var(--pq-text-muted)]">
              {ui.hasSideBySide
                ? l('双栏对照 PDF 仍可阅读，可重新生成标准译版。', 'The side-by-side PDF is still available. You can regenerate the standard translation.')
                : ui.hasTranslatedPdf ? l('已有译版 PDF。', 'A translated PDF is attached.') : l('尚无译版 PDF。', 'No translated PDF attached.')}
            </p>
          ) : null}

          {ui.phase === 'failed' ? (
            <div className="mt-1.5 space-y-0.5">
              <p className="text-[var(--pq-danger)]">{l('上次翻译失败。', 'The last translation failed.')}</p>
              <p className="text-[var(--pq-text-muted)]">{actionErrorText(l, ui.errorKind)}</p>
              {ui.failureAdvice ? (
                <p className="text-[var(--pq-text-muted)]">
                  {ui.failureAdvice === 'partialExport'
                    ? l('存在未完成的翻译项。可在 RetainPDF 中启用部分导出，或仅重试翻译阶段。', 'Some items remain untranslated. Enable partial export in RetainPDF or retry only the translation stage.')
                    : ui.failureAdvice === 'credential'
                      ? actionErrorText(l, 'credentialEncrypted')
                      : ui.failureAdvice === 'retry'
                        ? l('服务报告此失败可重试；请稍后重试，或在 RetainPDF 中重试失败阶段。', 'The service reports this failure can be retried. Try again later or retry the failed stage in RetainPDF.')
                        : l('请在 RetainPDF 中查看失败阶段的诊断建议并检查设置后重试。', 'Review the failed stage diagnostics in RetainPDF and check its settings before retrying.')}
                </p>
              ) : null}
            </div>
          ) : null}

          {ui.phase === 'canceled' ? (
            <p className="mt-1.5 text-[var(--pq-text-muted)]">
              {l('翻译已取消。', 'Translation canceled.')}
            </p>
          ) : null}

          {ui.phase === 'ready' ? (
            <>
              <p className="mt-1.5 text-[var(--pq-success)]">
                {ui.hasSideBySide
                  ? translatedAttachmentIds && !translatedAttachmentIds.includes(job?.attachmentId ?? '')
                    ? l('双栏对照 PDF 已附加。', 'Side-by-side PDF attached.')
                    : l('译版 PDF 与双栏对照 PDF 已附加。', 'Translated PDF and side-by-side PDF attached.')
                  : l('译版 PDF 已附加。', 'Translated PDF attached.')}
              </p>
              {serviceAvailable && job?.jobId ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleSideBySide()}>
                    {busy === 'sideBySide' ? l('正在下载…', 'Downloading…') : l('下载双栏对照 PDF', 'Download side-by-side PDF')}
                  </Button>
                  {stageAvailable('render', false) ? (
                    <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetryStage({ stage: 'render', createNewJob: false })}>
                      {l('仅重新排版渲染', 'Render layout again')}
                    </Button>
                  ) : null}
                  {stageAvailable('ocr', true) ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy !== null}
                      onClick={() => void handleRetryStage({ stage: 'ocr', createNewJob: true, forceFullReprocess: true, useCurrentSettings: true })}
                    >
                      {l('按当前设置重跑', 'Rerun with current settings')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {ui.phase === 'unavailable' ? (
            <div role="status" className="mt-1.5 space-y-1.5">
              <p className="text-[var(--pq-text-muted)]">{unavailableText(l, ui)}</p>
              {ui.unavailableReason !== 'missingPdf' ? (
                <Button size="sm" variant="secondary" onClick={() => void load()}>
                  {l('重新检测', 'Check again')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {ui.pageCountMismatch ? (
            <p role="status" className="mt-1.5 text-[var(--pq-warning)]">
              {l(
                `译版与原文页数不一致（原文 ${ui.pageCountMismatch.original} 页，译版 ${ui.pageCountMismatch.translated} 页），对照阅读可能错位。`,
                `Page counts differ (original ${ui.pageCountMismatch.original}, translated ${ui.pageCountMismatch.translated}); side-by-side reading may be misaligned.`,
              )}
            </p>
          ) : null}

          {actionError ? (
            <p role="alert" className="mt-1.5 text-[var(--pq-danger)]">{actionErrorText(l, actionError)}</p>
          ) : null}

          {ui.phase === 'running' || ui.phase === 'idle' || ui.phase === 'failed' || ui.phase === 'canceled' ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {ui.phase === 'running' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy === 'cancel'}
                  onClick={() => void handleCancel()}
                >
                  {busy === 'cancel' ? l('正在取消…', 'Canceling…') : l('取消翻译', 'Cancel translation')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!ui.canStart || busy === 'start'}
                  onClick={() => void handleStart()}
                >
                  {startLabel}
                </Button>
              )}
            </div>
          ) : null}
          {serviceAvailable && job?.jobId && (ui.phase === 'failed' || ui.phase === 'canceled') ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {job.failureCode === 'translation_unresolved_items' ? (
                <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetryStage({ stage: 'translation', createNewJob: true, allowPartialExport: true })}>
                  {l('允许部分导出并重试', 'Allow partial export and retry')}
                </Button>
              ) : null}
              {stageAvailable('translation', true) ? (
                <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetryStage({ stage: 'translation', createNewJob: true })}>
                  {l('仅重试翻译', 'Retry translation only')}
                </Button>
              ) : null}
              {stageAvailable('render', false) ? (
                <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetryStage({ stage: 'render', createNewJob: false })}>
                  {l('仅重新排版渲染', 'Render layout again')}
                </Button>
              ) : null}
              {stageAvailable('ocr', true) ? (
                <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRetryStage({ stage: 'ocr', createNewJob: true, forceFullReprocess: true, useCurrentSettings: true })}>
                  {l('彻底重跑', 'Full reprocess')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </details>
  );
}
