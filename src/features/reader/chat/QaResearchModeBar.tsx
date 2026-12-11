import { useState } from 'react';
import { X } from 'lucide-react';
import type { QaResearchSkill } from '../../../shared/qaResearchSkills.cjs';
import type { ReaderQaScopeMode } from '../../../types/reader';
import { isCloudQaEndpoint } from '../readerQaResearchUi';
import type { ReaderChatLocaleText } from './chatHelpers';

const dismissedPrivacyModes = new Set<string>();

export function QaResearchModeBar({ skill, l, scopeMode, ragEnabled, paperIds, modelBaseUrl, onSelect, onRagChange, onScopeChange }: {
  skill: QaResearchSkill;
  l: ReaderChatLocaleText;
  scopeMode: ReaderQaScopeMode;
  ragEnabled: boolean;
  paperIds: string[];
  modelBaseUrl?: string;
  onSelect?: (id: string | null) => void;
  onRagChange: (enabled: boolean) => void;
  onScopeChange: (mode: ReaderQaScopeMode, ids: string[]) => void;
}) {
  const [, setPrivacyRevision] = useState(0);
  const showPrivacy = skill.cloudPrivacyNotice && isCloudQaEndpoint(modelBaseUrl) && !dismissedPrivacyModes.has(skill.id);
  return (
    <div data-testid="qa-research-status" className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--pq-text-muted)]">
      <span className="max-w-full break-words rounded-full bg-[var(--pq-accent-soft)] px-2 py-1 text-[var(--pq-accent)]">{l(skill.label, skill.labelEn)}</span>
      {!skill.allowedScopes.includes(ragEnabled ? scopeMode : 'current') ? (
        <button type="button" className="max-w-full break-words text-left text-[var(--pq-warning)]" onClick={() => {
          onRagChange(true);
          onScopeChange(skill.allowedScopes[0], paperIds);
        }}>
          {l('当前范围不适用，切换至', 'Scope unavailable; switch to')}{' '}
          {skill.allowedScopes[0] === 'current' ? l('当前文献', 'Current paper') : l('选定文献', 'Selected papers')}
        </button>
      ) : null}
      <button type="button" onClick={() => onSelect?.(null)} aria-label={l('退出科研模式', 'Exit research mode')} className="pq-icon-button h-6 w-6"><X className="h-3 w-3" /></button>
      {showPrivacy ? (
        <div className="flex w-full min-w-0 items-start gap-1.5 rounded-lg bg-[var(--pq-warning-bg)] p-2 text-[var(--pq-warning)]">
          <span className="min-w-0 flex-1 break-words">{l('云端模型会接收检索片段；未发表手稿请先确认服务方的保密与数据政策。', 'Retrieved passages will be sent to a cloud model. Check the provider’s confidentiality and data policy for unpublished manuscripts.')}</span>
          <button type="button" aria-label={l('关闭隐私提醒', 'Dismiss privacy notice')} onClick={() => {
            dismissedPrivacyModes.add(skill.id);
            setPrivacyRevision((value) => value + 1);
          }}><X className="h-3 w-3" /></button>
        </div>
      ) : null}
    </div>
  );
}
