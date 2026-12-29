import { ConfirmHost } from '../../src/ui/confirmHost';
import { useRef, useState } from 'react';
import { QaComposerBar } from '../../src/features/reader/chat/QaComposerBar';
import { ChatMessageRow } from '../../src/features/reader/chat/ChatMessageRow';
import { useImeSafeTextareaValue } from '../../src/hooks/useImeSafeTextareaValue';
import type { DocumentChatMessage, QaRetrievalMode, ReaderQaScopeMode } from '../../src/types/reader';

const noop = () => {};
export const researchMessage: DocumentChatMessage = {
  id: 'answer', role: 'assistant', createdAt: 1, content: '原文测得提升 12% [S1]。\n\n仍有待核对的结果 [S9]。',
  citations: [{ id: 'c1', label: '1', paperId: 'p1', sourceType: 'pdf-text', pageIndex: 2 }],
  researchSkill: { id: 'forensic-audit', version: '1.0.0', label: '法医级批判体检', labelEn: 'Forensic Audit' },
  locatorState: 'page-grounded',
  evidenceAudit: { danglingCitations: ['[S9]'], noteAsPaperWarnings: ['[S2]'], unanchoredQuantCount: 1, locatorState: 'page-grounded', singleRoundFallback: true },
};
export function QaResearchUiFixture({
  width = 408, initialSkillId = null, initialInput = '', initialScope = 'current', initialPaperIds = [],
  initialRetrievalMode = 'single', modelBaseUrl = 'https://example.test/v1',
  message = researchMessage, showMessage = true, detached = false, language = 'zh-CN', onSubmit = noop, onDeleteMessage,
}: {
  width?: number; initialSkillId?: string | null; initialInput?: string; initialScope?: ReaderQaScopeMode;
  initialPaperIds?: string[]; initialRetrievalMode?: QaRetrievalMode;
  language?: 'en-US' | 'zh-CN';
  modelBaseUrl?: string; message?: DocumentChatMessage; showMessage?: boolean; detached?: boolean;
  onDeleteMessage?: (id: string) => void;
  onSubmit?: (inputOverride?: string, onAccepted?: () => void) => void;
}) {
  const [input, setInput] = useState(initialInput);
  const [skill, setSkill] = useState(initialSkillId);
  const [scope, setScope] = useState<ReaderQaScopeMode>(initialScope);
  const [paperIds, setPaperIds] = useState<string[]>(initialPaperIds);
  const [retrievalMode, setRetrievalMode] = useState<QaRetrievalMode>(initialRetrievalMode);
  const [rag, setRag] = useState(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerInput = useImeSafeTextareaValue(input, setInput);
  const l = (zh: string, en: string) => language === 'en-US' ? en : zh;
  return (
    <div data-testid="qa-fixture" data-detached={detached} style={{ width, maxWidth: '100%', minHeight: 700, display: 'flex', flexDirection: 'column', background: 'var(--pq-surface-1)', color: 'var(--pq-text)' }}>
      {onDeleteMessage && <ConfirmHost />}
      <div className="border-b p-3 text-sm font-semibold">{detached ? '独立问答窗口' : '文档问答'}</div>
      <div className="min-w-0 flex-1 p-4">
        {showMessage ? <ChatMessageRow message={message} sessionId="fixture" l={l} locale={language} loading={false} copyFeedback={null} onDeleteMessage={onDeleteMessage} onCopy={noop} onCitationClick={noop} /> : null}
      </div>
      <QaComposerBar l={l} textareaRef={textareaRef} composerInput={composerInput} hasBlocks selectedExcerpt={null} attachments={[]}
        qaRagEnabled={rag} qaRetrievalMode={retrievalMode} qaScopeMode={scope} qaScopePaperIds={paperIds} qaScopePaperOptions={[]}
        qaQuickTemplates={['methods', 'limitations', 'derive', 'compare', 'critique'].map((command) => ({ id: command, command: `/${command}`, label: command, prompt: command }))}
        qaAnswerRenderMode="markdown" qaReasoningEffort="auto" screenshotLoading={false} selectedSessionRunning={false}
        activeResearchSkillId={skill} onSelectResearchSkill={setSkill} modelBaseUrl={modelBaseUrl}
        onSubmit={onSubmit} onQaRagEnabledChange={setRag} onQaRetrievalModeChange={(mode) => setRetrievalMode(mode ?? 'single')}
        onQaScopeChange={(nextMode, nextIds) => { setScope(nextMode); setPaperIds(nextIds); }}
        onQaAnswerRenderModeChange={noop} onQaReasoningEffortChange={noop} onAppendSelectedExcerpt={noop}
        onSelectImageAttachments={noop} onSelectFileAttachments={noop} onCaptureScreenshot={noop} onRemoveAttachment={noop} />
    </div>
  );
}
