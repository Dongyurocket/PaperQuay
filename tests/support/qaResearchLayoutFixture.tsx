import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatWorkspacePanel } from '../../src/features/reader/assistantSidebarChat';
import { FloatingAssistantPanel } from '../../src/features/reader/readerFloatingAssistantPanel';
import type { ReaderQaScopeMode } from '../../src/types/reader';
import { researchMessage } from './qaResearchUiFixture';

const noop = () => {};
const params = new URLSearchParams(location.search);
const width = Number(params.get('width') || 408);
const floating = params.get('floating') === 'true';
if (floating) localStorage.setItem('paperquay:floating-assistant-rect:v1', JSON.stringify({ x: 12, y: 12, width, height: 836 }));
if (params.get('dark') === 'true') document.documentElement.classList.add('dark');

function Fixture() {
  const scenario = params.get('scenario') || 'status';
  const [input, setInput] = useState(scenario === 'slash' ? '/' : '');
  const [skill, setSkill] = useState<string | null>(scenario === 'default' || scenario === 'slash' ? null : 'forensic-audit');
  const [paperIds, setPaperIds] = useState<string[]>([]);
  const [scope, setScope] = useState<ReaderQaScopeMode>('current');
  useEffect(() => { document.documentElement.dataset.qaFixtureReady = 'true'; }, []);
  const chatProps = {
    sessions: [], selectedSessionId: 'fixture', messages: scenario === 'empty' ? [] : [researchMessage], input,
    loading: false, error: '', hasBlocks: true, selectedExcerpt: null, attachments: [],
    qaModelPresets: [{ id: 'local', label: 'Local test model', baseUrl: 'https://example.test/v1', apiKey: '', model: 'test', apiMode: 'chat_completions' as const }],
    selectedQaPresetId: 'local', qaRagEnabled: true, qaRetrievalMode: 'single' as const,
    retrievalRound: 0, retrievalMaxRounds: 0, retrievalSteps: [], retrievalCitations: [], retrievalTrace: null,
    qaScopeMode: scope, qaScopePaperIds: paperIds, qaScopePaperOptions: [{id: 'p1', title: 'Fixture paper'}],
    qaQuickTemplates: ['methods', 'limitations', 'derive', 'compare', 'critique'].map((command) => ({ id: command, command: `/${command}`, label: command, prompt: command })),
    qaAnswerRenderMode: 'markdown' as const, qaReasoningEffort: 'auto' as const, screenshotLoading: false,
    activeResearchSkillId: skill, onSelectResearchSkill: setSkill, onInputChange: setInput,
    onSubmit: noop, onQaPresetChange: noop, onQaRagEnabledChange: noop, onQaRetrievalModeChange: noop,
    onQaScopeChange: (mode: ReaderQaScopeMode, ids: string[]) => { setScope(mode); setPaperIds(ids); }, onQaAnswerRenderModeChange: noop, onQaReasoningEffortChange: noop,
    onSessionCreate: noop, onSessionSelect: noop, onSessionDelete: noop, onAppendSelectedExcerpt: noop,
    onSelectImageAttachments: noop, onSelectFileAttachments: noop, onCaptureScreenshot: noop, onRemoveAttachment: noop,
    onCitationClick: noop, onDetachAssistant: noop, onAttachAssistant: noop,
  };
  return floating
    ? <FloatingAssistantPanel title="Research QA isolated fixture" onAttachAssistant={noop} chatProps={chatProps} />
    : <div style={{ width, height: '100vh' }}><ChatWorkspacePanel {...chatProps} /></div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
