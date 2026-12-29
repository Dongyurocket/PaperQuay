import { useRef, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { toast } from '../../../ui/toast';
import {
  runRebuildSteps,
  type AttachmentChangeResultWithRebuild,
  type AttachmentRebuildStatus,
} from '../attachmentChange';

interface Job {
  result: AttachmentChangeResultWithRebuild;
  steps?: Array<() => Promise<void>>;
  running: boolean;
}

export interface AttachmentRebuildJobState {
  running: boolean;
  status: AttachmentRebuildStatus;
  taskId: string | null;
  reason?: string | null;
  error?: string;
  operationId?: string;
}

export function useAttachmentRebuild(storageDir?: string | null) {
  const l = useLocaleText();
  const jobs = useRef(new Map<string, Job>());
  const [states, setStates] = useState<Record<string, AttachmentRebuildJobState>>({});

  async function run(result: AttachmentChangeResultWithRebuild) {
    const { paperId, operationId } = result;
    const previous = jobs.current.get(paperId);
    if (previous?.running) return;
    const job: Job = previous?.result.operationId === operationId ? previous : { result, running: false };
    jobs.current.set(paperId, job);
    job.running = true;
    const taskId = result.rebuild?.taskId ?? operationId;
    setStates(current => ({
      ...current,
      [paperId]: { running: true, status: 'running', taskId, reason: null, operationId },
    }));
    try {
      const { attachmentRebuildSteps } = await import('../attachmentRebuild');
      job.steps ??= attachmentRebuildSteps(result, storageDir, l);
      await runRebuildSteps(job.steps);
      jobs.current.delete(paperId);
      setStates(current => ({
        ...current,
        [paperId]: { running: false, status: 'succeeded', taskId, reason: null, operationId },
      }));
      toast.success(l('原文已重新解析并建立索引', 'Original parsed and indexed'));
    } catch (error) {
      job.running = false;
      const message = error instanceof Error ? error.message : String(error);
      setStates(current => ({
        ...current,
        [paperId]: { running: false, status: 'failed', taskId, reason: message, error: message, operationId },
      }));
      toast.error(l('附件已保存，可在详情中重试失败任务', 'Attachment saved. Retry the failed task in details.'), { description: message });
    }
  }

  function retry(paperId: string) {
    const job = jobs.current.get(paperId);
    if (job) void run(job.result);
  }

  return { states, run, retry };
}

export type AttachmentRebuild = ReturnType<typeof useAttachmentRebuild>;
