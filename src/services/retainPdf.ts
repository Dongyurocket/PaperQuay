import { emitNativePaperUpdated } from '../features/literature/libraryEvents';
import { invoke } from '../platform/electron/core';
import { listen } from '../platform/electron/event';
import type { LiteraturePaper } from '../types/library';
import {
  failBackgroundTask,
  finishBackgroundTask,
  removeBackgroundTask,
  upsertBackgroundTask,
} from './backgroundTasks';

export const RETAINPDF_TRANSLATION_EVENT = 'paperquay://retainpdf-translation';

export interface RetainPdfConfigSummary {
  provider: 'paddle' | 'mineru';
  model: string;
  baseUrl: string;
  ready: boolean;
  missing: string[];
  configPath: string;
  credentialEncryptedInRetainPdf?: boolean;
  pendingCredentialRefCheck?: boolean;
}

export interface RetainPdfProgress {
  current: number | null;
  total: number | null;
  percent: number | null;
}

export interface RetainPdfJob {
  failureCode?: string;
  failedStage?: string;
  failureCategory?: string;
  retryable?: boolean;
  suggestion?: string;
  paperId: string;
  paperTitle: string;
  jobId: string;
  runToken?: string;
  status: string;
  stage: string;
  stageDetail: string;
  progress: RetainPdfProgress | null;
  error: string;
  createdAt: number;
  updatedAt: number;
  attachmentId: string;
  sideBySideAttachmentId?: string;
  pageCountMismatch: { original: number; translated: number } | null;
}

const ACTIVE_RETAINPDF_JOB_STATUSES = new Set([
  'starting',
  'uploading',
  'submitting',
  'queued',
  'running',
  'downloading',
  'attaching',
]);

/**
 * 校验收到的 RetainPDF 事件是否属于当前活跃/最新运行，防止旧任务的迟到事件覆盖新任务。
 * 优先按 `runToken` 精确匹配；缺省 `runToken` 时退回 `jobId` + `createdAt` 校验。
 */
export function shouldAcceptRetainPdfJobEvent(
  currentJob: RetainPdfJob | null | undefined,
  incomingJob: RetainPdfJob | null | undefined,
): boolean {
  if (!incomingJob) return false;
  if (!currentJob) return true;
  if (currentJob.paperId !== incomingJob.paperId) return false;

  const currentRunToken = (currentJob.runToken ?? '').trim();
  const incomingRunToken = (incomingJob.runToken ?? '').trim();
  const currentActive = ACTIVE_RETAINPDF_JOB_STATUSES.has(currentJob.status);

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

const knownJobObservers = new Set<(job: RetainPdfJob) => void>();

function notifyKnownRetainPdfJob(job: RetainPdfJob | null | undefined): void {
  if (!job?.paperId) return;
  for (const observer of knownJobObservers) {
    observer(job);
  }
}

export interface RetainPdfStatus {
  degraded?: boolean;
  healthStatus?: string;
  supportsDesktopCredentialRef?: boolean;
  appVersion?: string;
  rprFitAvailable?: boolean;
  installed: boolean;
  running: boolean;
  apiBase: string;
  executablePath: string;
  config: RetainPdfConfigSummary | null;
  jobs: RetainPdfJob[];
}

export interface RetainPdfStageActions {
  available: boolean;
  jobId: string;
  stages: Array<Record<string, unknown> | string>;
  [key: string]: unknown;
}

export interface RetainPdfTranslationEvent {
  phase: 'progress' | 'attached' | 'failed' | 'canceled';
  variant?: 'standard' | 'sbs';
  sideBySideAttachmentId?: string;
  job: RetainPdfJob;
  paper?: LiteraturePaper;
  pageCountMismatch?: { original: number; translated: number } | null;
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error;
  }
  return fallback;
}

export function retainPdfTaskId(paperId: string): string {
  return `retainpdf:${paperId}`;
}

export async function getRetainPdfStatus(): Promise<RetainPdfStatus> {
  try {
    return await invoke<RetainPdfStatus>('retainpdf_get_status');
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取 RetainPDF 状态失败'));
  }
}

export async function getRetainPdfTranslation(paperId: string): Promise<RetainPdfJob | null> {
  try {
    return await invoke<RetainPdfJob | null>('retainpdf_get_translation', { paperId });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取 RetainPDF 任务失败'));
  }
}

export async function startRetainPdfTranslation(paperId: string): Promise<RetainPdfJob> {
  try {
    const job = await invoke<RetainPdfJob>('retainpdf_start_translation', { paperId });
    notifyKnownRetainPdfJob(job);
    return job;
  } catch (error) {
    throw new Error(toErrorMessage(error, '启动 RetainPDF 翻译失败'));
  }
}

const startInFlight = new Map<string, Promise<RetainPdfJob>>();

/** 同一文献的启动请求合并为一个：详情面板与文献库操作栏共用，避免双启动。 */
export function startRetainPdfTranslationOnce(paperId: string): Promise<RetainPdfJob> {
  const existing = startInFlight.get(paperId);
  if (existing) {
    return existing;
  }
  const pending = startRetainPdfTranslation(paperId).finally(() => {
    startInFlight.delete(paperId);
  });
  startInFlight.set(paperId, pending);
  return pending;
}

export async function cancelRetainPdfTranslation(paperId: string): Promise<RetainPdfJob> {
  try {
    const job = await invoke<RetainPdfJob>('retainpdf_cancel_translation', { paperId });
    notifyKnownRetainPdfJob(job);
    return job;
  } catch (error) {
    throw new Error(toErrorMessage(error, '取消 RetainPDF 翻译失败'));
  }
}

export async function getRetainPdfStageActions(paperId: string): Promise<RetainPdfStageActions> {
  try {
    return await invoke<RetainPdfStageActions>('retainpdf_get_stage_actions', { paperId });
  } catch {
    return { available: false, jobId: '', stages: [] };
  }
}

export async function retryRetainPdfStage(
  paperId: string,
  request: {
    stage: 'ocr' | 'translation' | 'render';
    createNewJob?: boolean;
    forceFullReprocess?: boolean;
    allowPartialExport?: boolean;
    bypassCache?: boolean;
    useCurrentSettings?: boolean;
  },
): Promise<RetainPdfJob & { attachedToActiveDerivedJob?: boolean }> {
  try {
    const job = await invoke<RetainPdfJob & { attachedToActiveDerivedJob?: boolean }>('retainpdf_retry_stage', {
      paperId,
      ...request,
    });
    notifyKnownRetainPdfJob(job);
    return job;
  } catch (error) {
    throw new Error(toErrorMessage(error, '重试 RetainPDF 阶段失败'));
  }
}

export async function downloadRetainPdfSideBySide(paperId: string): Promise<RetainPdfJob> {
  try {
    const job = await invoke<RetainPdfJob>('retainpdf_download_side_by_side', { paperId });
    notifyKnownRetainPdfJob(job);
    return job;
  } catch (error) {
    throw new Error(toErrorMessage(error, '下载双栏对照 PDF 失败'));
  }
}

export function bindRetainPdfBackgroundTasks(): () => void {
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  const latestJobsByPaperId = new Map<string, RetainPdfJob>();

  const observeKnownJob = (knownJob: RetainPdfJob) => {
    const paperId = knownJob.paperId?.trim();
    if (!paperId) return;
    const current = latestJobsByPaperId.get(paperId) ?? null;
    if (shouldAcceptRetainPdfJobEvent(current, knownJob)) {
      latestJobsByPaperId.set(paperId, knownJob);
    }
  };
  knownJobObservers.add(observeKnownJob);

  listen<RetainPdfTranslationEvent>(RETAINPDF_TRANSLATION_EVENT, ({ payload }) => {
    const job = payload?.job;
    const paperId = job?.paperId?.trim();
    if (!paperId) {
      return;
    }

    const currentJob = latestJobsByPaperId.get(paperId) ?? null;
    if (!shouldAcceptRetainPdfJobEvent(currentJob, job)) {
      return;
    }
    latestJobsByPaperId.set(paperId, job);

    const taskId = retainPdfTaskId(paperId);
    const title = job.paperTitle?.trim() || paperId;

    if (payload.phase === 'attached') {
      if (payload.variant !== 'sbs') {
        finishBackgroundTask(taskId);
      }
      if (payload.paper) {
        emitNativePaperUpdated(payload.paper);
      }
      return;
    }

    if (payload.phase === 'failed') {
      failBackgroundTask(taskId, job.error?.trim() || 'RetainPDF 翻译失败', {
        kind: 'translate',
        title,
      });
      return;
    }

    if (payload.phase === 'canceled') {
      removeBackgroundTask(taskId);
      return;
    }

    upsertBackgroundTask({
      id: taskId,
      kind: 'translate',
      title,
      completed: job.progress?.current ?? null,
      total: job.progress?.total ?? null,
    });
  })
    .then((nextUnsubscribe) => {
      if (disposed) {
        nextUnsubscribe();
      } else {
        unsubscribe = nextUnsubscribe;
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    knownJobObservers.delete(observeKnownJob);
    latestJobsByPaperId.clear();
    unsubscribe?.();
  };
}
