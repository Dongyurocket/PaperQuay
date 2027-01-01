import type { LiteraturePaper } from '../../../types/library';
import type { RagAggregateStatus } from '../../../services/ragIndexStatus';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatQaContext,
  DocumentChatRenderMode,
  DocumentChatSession,
  PaperHistoryRecord,
  PdfSource,
  PositionedMineruBlock,
  QaModelPreset,
  QaRetrievalStep,
  QaRetrievalTrace,
  QaSessionScopeType,
  QaSessionSearchHit,
  QaSynthesisChapterProgress,
  ReaderQaScopeMode,
  ReaderSettings,
  SummaryBlockInput,
  WorkspaceItem,
} from '../../../types/reader';
import {
  ensureQaSessionsMigratedToSqlite,
  getQaSession,
  isQaSessionSqliteAvailable,
  listQaSessions,
  type QaSessionMutationEvent,
} from '../../../services/qaSessions';
import type { OpenGlobalQaSessionEventDetail } from '../../../app/appEvents';
import { formatQaSessionAsMarkdown } from '../readerQaCommands';
import { buildMineruMarkdownDocument } from '../../../services/summarySource';
import { estimateTextTokens } from '../../../shared/qaTokenEstimate.cjs';
import { buildHtmlVisualQaPrompt, buildMarkdownQaPrompt } from '../../../shared/qaPromptSystem.cjs';
import { getQaResearchSkill } from '../../../shared/qaResearchSkills.cjs';
import { getToolDefinitions } from '../../../shared/qaToolDefinitions.cjs';
import {
  buildQaSessionTitle,
  createChatMessage,
  createQaSession,
  updateQaSession,
} from '../documentReaderShared';
import { formatQaContextStatus } from '../readerQaContext';
import { readerQaStreamStore } from '../readerAssistantSidebarProps';
import {
  mergeRetrievalMetaIntoTrace,
  type RagRetrievalTraceMetadata,
} from '../readerRag';
import {
  buildSynthesisChapterProgressTrace,
  upsertSynthesisChapterProgress,
} from '../longDocQaHelpers';
import type { ReaderTabState } from './readerTabContext';

export {
  applyLockedSectionToQaPayload, buildLockedSectionPrefix, dedupeRagChunksAgainstLockedSection,
  extractLocalChunksForOutlineNode, LOCKED_SECTION_MAX_TOKENS, prependLockedSectionPrefix,
  resolveLongDocTurnMeta, resolveLongDocTurnScopeAndPrefix, resolveSelectedChapterScopeFilter,
  shouldEnableQaSynthesisMapReduce, upsertSynthesisChapterProgress,
} from '../longDocQaHelpers';

export {
  attachRetrievalMetadataToQaContext, buildQaRerankConfig, buildRangeFilterFromQaDirectives,
  evaluateQueryRewriteShortCircuit, extractRetrievalTraceMetadata, hasExplicitStructuralSignal,
  isAmbiguousBarePronounQuestion, mergeRetrievalMetaIntoTrace, resolveQaQueryWithShortCircuit,
  shouldShortCircuitQueryRewrite, type QaRerankPresetSlice, type QaRerankSettingsSlice,
  type QueryRewriteShortCircuitDecision, type QueryRewriteShortCircuitOptions,
  type RagRetrievalTraceMetadata,
} from '../readerRag';

export const MAX_QA_IMAGE_BYTES = 8 * 1024 * 1024;
export const EMPTY_RETRIEVAL_STEPS: QaRetrievalStep[] = [];
export const EMPTY_RETRIEVAL_CITATIONS: DocumentChatCitation[] = [];

type LocalizeFn = (zh: string, en: string) => string;

export interface QaRetrievalResetSetters {
  setRetrievalTrace: ReaderTabState['setRetrievalTrace']; setRetrievalRound: ReaderTabState['setRetrievalRound'];
  setRetrievalMaxRounds: ReaderTabState['setRetrievalMaxRounds']; setRetrievalSteps: ReaderTabState['setRetrievalSteps'];
  setRetrievalCitations: ReaderTabState['setRetrievalCitations'];
}

export function resetQaRetrievalUi(setters: QaRetrievalResetSetters): void {
  setters.setRetrievalTrace(null); setters.setRetrievalRound(0); setters.setRetrievalMaxRounds(0);
  setters.setRetrievalSteps(EMPTY_RETRIEVAL_STEPS); setters.setRetrievalCitations(EMPTY_RETRIEVAL_CITATIONS);
}

export function buildQaScopePaperOptions(
  notePaperCandidates: LiteraturePaper[],
  ragBadgeByDocumentKey: Record<string, RagAggregateStatus>,
) {
  return notePaperCandidates
    .filter((paper) => paper.ragEnabled !== false)
    .map((paper) => ({
      id: paper.id,
      title: paper.title,
      titleZh: paper.titleZh ?? undefined,
      categoryIds: paper.categoryIds ?? [],
      ragBadge: ragBadgeByDocumentKey[paper.id] ?? ragBadgeByDocumentKey[`native-library:${paper.id}`],
    }));
}

export function removeQaTurnPair(
  session: DocumentChatSession,
  messageId: string,
): DocumentChatSession | null {
  const idx = session.messages.findIndex((msg) => msg.id === messageId);
  if (idx < 0) return null;
  const target = session.messages[idx];
  const removeIds = new Set<string>([target.id]);
  if (target.role === 'user' && session.messages[idx + 1]?.role === 'assistant') {
    removeIds.add(session.messages[idx + 1].id);
  } else if (target.role === 'assistant' && idx > 0 && session.messages[idx - 1]?.role === 'user') {
    removeIds.add(session.messages[idx - 1].id);
  }
  return {
    ...session,
    messages: session.messages.filter((msg) => !removeIds.has(msg.id)),
    updatedAt: Date.now(),
  };
}

export function resolvePaperTitleForWorkspace(
  workspaceId: string,
  currentDocument: WorkspaceItem,
  notePaperCandidates: LiteraturePaper[],
): string | null {
  if (!workspaceId) return null;
  if (workspaceId === currentDocument.workspaceId) return currentDocument.title;
  if (workspaceId.startsWith('native-library:')) {
    const paperId = workspaceId.slice('native-library:'.length);
    const matched = notePaperCandidates.find((paper) => paper.id === paperId);
    if (matched) return matched.titleZh || matched.title;
  }
  if (workspaceId.startsWith('standalone:')) {
    const filePath = workspaceId.slice('standalone:'.length);
    const parts = filePath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || filePath;
  }
  return workspaceId;
}

export function mergeRefreshedQaSessions(
  remoteRows: DocumentChatSession[],
  localSessions: DocumentChatSession[],
  runningSet: Set<string>,
  options?: { keepBlankLocal?: boolean; fallbackToLocalWhenEmpty?: boolean },
): DocumentChatSession[] {
  const byId = new Map(remoteRows.map((item) => [item.id, item]));
  for (const local of localSessions) {
    const keepBlank = options?.keepBlankLocal && local.messages.length === 0 && !byId.has(local.id);
    if (runningSet.has(local.id) || keepBlank) {
      byId.set(local.id, local);
    }
  }
  const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  return options?.fallbackToLocalWhenEmpty && merged.length === 0 ? localSessions : merged;
}

export function searchQaSessionsLocally(
  trimmedQuery: string,
  scope: 'paper' | 'global' | 'all',
  paperSessions: DocumentChatSession[],
  globalSessions: DocumentChatSession[],
): QaSessionSearchHit[] {
  const lower = trimmedQuery.toLowerCase();
  const pool =
    scope === 'paper'
      ? paperSessions
      : scope === 'global'
        ? globalSessions
        : [...paperSessions, ...globalSessions];
  const hits: QaSessionSearchHit[] = [];
  for (const session of pool) {
    const titleMatch = !lower || session.title.toLowerCase().includes(lower);
    const matchedMsg = lower
      ? session.messages.find((msg) => msg.content.toLowerCase().includes(lower))
      : undefined;
    if (!titleMatch && !matchedMsg) continue;
    hits.push({
      session,
      matchedIn: titleMatch && matchedMsg ? 'both' : titleMatch ? 'title' : 'message',
      matchedMessageId: matchedMsg?.id ?? null,
      matchedSnippet: matchedMsg ? matchedMsg.content.slice(0, 140) : null,
      messageCount: session.messageCount ?? session.messages.length,
    });
  }
  return hits;
}

export async function hydrateWorkspaceQaSessionsFromSqlite(params: {
  workspaceId: string;
  history: PaperHistoryRecord | null;
  locale: 'zh-CN' | 'en-US';
  fallbackPresetId: string;
}): Promise<{
  paperSessions: DocumentChatSession[];
  globalSessions: DocumentChatSession[];
  selectedSessionId: string;
  selectedPresetId: string;
}> {
  const { workspaceId, history, locale, fallbackPresetId } = params;
  await ensureQaSessionsMigratedToSqlite();
  const [paperRows, globalRows] = await Promise.all([
    listQaSessions({ scopeType: 'paper', workspaceId, includeMessages: true }),
    listQaSessions({ scopeType: 'global', includeMessages: true }),
  ]);

  const normalizedPaper: DocumentChatSession[] = paperRows.map((item) => ({
    ...item,
    scopeType: 'paper',
    workspaceId: item.workspaceId || workspaceId,
  }));
  const normalizedGlobal: DocumentChatSession[] = globalRows.map((item) => ({
    ...item,
    scopeType: 'global',
    workspaceId: null,
  }));
  const paperSessions =
    normalizedPaper.length > 0
      ? normalizedPaper
      : [createQaSession(locale, { scopeType: 'paper', workspaceId })];

  const preferredId = history?.selectedQaSessionId?.trim() || '';
  const selectedSessionId =
    preferredId &&
    (paperSessions.some((item) => item.id === preferredId) ||
      normalizedGlobal.some((item) => item.id === preferredId))
      ? preferredId
      : paperSessions[0]?.id ?? normalizedGlobal[0]?.id ?? '';
  const selectedPresetId =
    history?.selectedQaPresetId?.trim() ||
    paperSessions[0]?.presetId ||
    fallbackPresetId;

  return { paperSessions, globalSessions: normalizedGlobal, selectedSessionId, selectedPresetId };
}

export async function resolveExportableQaSessionMarkdown(params: {
  sessionId?: string;
  findSessionById: (id: string) => DocumentChatSession | null;
  activeQaSession: DocumentChatSession | null;
  resolvePaperTitle: (workspaceId: string) => string | null;
  currentDocumentTitle: string;
  locale: 'zh-CN' | 'en-US';
  l: LocalizeFn;
}): Promise<string | null> {
  let target = (params.sessionId ? params.findSessionById(params.sessionId) : null) ?? params.activeQaSession;
  if (
    target &&
    target.messages.length === 0 &&
    (target.messageCount ?? 0) > 0 &&
    isQaSessionSqliteAvailable()
  ) {
    target = (await getQaSession(target.id).catch(() => null)) ?? target;
  }
  if (!target || target.messages.length === 0) return null;
  const titleContext =
    target.scopeType === 'global'
      ? params.l('跨文献全局会话', 'Cross-Paper Global Chat')
      : (target.workspaceId ? params.resolvePaperTitle(target.workspaceId) : null) || params.currentDocumentTitle;
  return formatQaSessionAsMarkdown(target, titleContext, params.locale);
}

export async function loadOrCreateExternalGlobalQaSession(params: {
  detail: OpenGlobalQaSessionEventDetail;
  globalSessions: DocumentChatSession[];
  locale: 'zh-CN' | 'en-US';
  presetId: string | null;
  l: LocalizeFn;
}): Promise<DocumentChatSession> {
  const { detail, globalSessions, locale, presetId, l } = params;
  let targetSession = globalSessions.find((item) => item.id === detail.sessionId) ?? null;
  if (!targetSession && isQaSessionSqliteAvailable()) {
    try {
      targetSession = await getQaSession(detail.sessionId);
    } catch (err) {
      console.warn('[qa-sessions] Failed to load global QA session.', err);
    }
  }
  if (targetSession) return targetSession;
  return {
    ...createQaSession(locale, {
      title: detail.title?.trim() || l('跨文献问答', 'Cross-Paper QA'),
      scopeType: 'global',
      workspaceId: null,
      ragScopeMode: 'selected',
      ragScopePaperIds: detail.paperIds,
      presetId,
    }),
    id: detail.sessionId,
  };
}

export function applyQaSessionMutationEvent(params: {
  event: QaSessionMutationEvent;
  workspaceId: string;
  runningSet: Set<string>;
  qaSessionsRef: ReaderTabState['qaSessionsRef'];
  qaGlobalSessionsRef: ReaderTabState['qaGlobalSessionsRef'];
  qaExternalSessionRef: ReaderTabState['qaExternalSessionRef'];
  setQaSessions: ReaderTabState['setQaSessions'];
  setQaGlobalSessions: ReaderTabState['setQaGlobalSessions'];
  setQaExternalSession: ReaderTabState['setQaExternalSession'];
}): void {
  const {
    event, workspaceId, runningSet,
    qaSessionsRef, qaGlobalSessionsRef, qaExternalSessionRef,
    setQaSessions, setQaGlobalSessions, setQaExternalSession,
  } = params;

  if (event.type === 'upsert') {
    const incoming = event.session;
    if (runningSet.has(incoming.id)) return;
    if (incoming.scopeType === 'global') {
      setQaGlobalSessions((current) => {
        const next = updateQaSession(current, incoming);
        qaGlobalSessionsRef.current = next;
        return next;
      });
    } else if (incoming.workspaceId === workspaceId) {
      setQaSessions((current) => {
        const next = updateQaSession(current, incoming);
        qaSessionsRef.current = next;
        return next;
      });
    } else if (qaExternalSessionRef.current?.id === incoming.id) {
      qaExternalSessionRef.current = incoming;
      setQaExternalSession(incoming);
    }
    return;
  }

  if (event.type === 'rename') {
    if (runningSet.has(event.sessionId)) return;
    const applyRename = (list: DocumentChatSession[]) =>
      list.map((item) =>
        item.id === event.sessionId
          ? { ...item, title: event.title, updatedAt: event.session?.updatedAt ?? Date.now() }
          : item,
      );
    setQaGlobalSessions((current) => {
      if (!current.some((item) => item.id === event.sessionId)) return current;
      const next = applyRename(current);
      qaGlobalSessionsRef.current = next;
      return next;
    });
    setQaSessions((current) => {
      if (!current.some((item) => item.id === event.sessionId)) return current;
      const next = applyRename(current);
      qaSessionsRef.current = next;
      return next;
    });
    if (qaExternalSessionRef.current?.id === event.sessionId) {
      const next = {
        ...qaExternalSessionRef.current,
        title: event.title,
        updatedAt: event.session?.updatedAt ?? Date.now(),
      };
      qaExternalSessionRef.current = next;
      setQaExternalSession(next);
    }
    return;
  }

  if (event.type === 'delete') {
    if (runningSet.has(event.sessionId)) return;
    setQaGlobalSessions((current) => {
      const next = current.filter((item) => item.id !== event.sessionId);
      if (next.length === current.length) return current;
      qaGlobalSessionsRef.current = next;
      return next;
    });
    setQaSessions((current) => {
      const next = current.filter((item) => item.id !== event.sessionId);
      if (next.length === current.length) return current;
      qaSessionsRef.current = next;
      return next;
    });
    if (qaExternalSessionRef.current?.id === event.sessionId) {
      qaExternalSessionRef.current = null;
      setQaExternalSession(null);
    }
  }
}

export function buildQaEmbeddingConfig(settings: ReaderSettings, embeddingApiKey: string) {
  const apiKey = embeddingApiKey.trim();
  return {
    configured: Boolean(apiKey && settings.embeddingBaseUrl.trim() && settings.embeddingModel.trim()),
    config: {
      baseUrl: settings.embeddingBaseUrl,
      apiKey,
      model: settings.embeddingModel,
      dimensions: settings.embeddingDimensions,
      timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
    },
  };
}

export function validateQaTurnPreconditions(params: {
  activeQaPreset: QaModelPreset | null;
  qaConfigured: boolean;
  turnAttachments: DocumentChatAttachment[];
  l: LocalizeFn;
}): { error: string; openPreferences: boolean } | null {
  const { activeQaPreset, qaConfigured, turnAttachments, l } = params;
  if (!activeQaPreset) {
    return {
      error: l('请先在设置中选择可用的问答模型配置。', 'Select an available QA model preset in Settings first.'),
      openPreferences: true,
    };
  }
  if (!qaConfigured) {
    return {
      error: l('问答模型未配置，请先填写 Base URL 和 API Key。', 'The QA model is not configured. Fill in the Base URL and API key first.'),
      openPreferences: true,
    };
  }
  const hasImageAttachment = turnAttachments.some(
    (item) => item.kind === 'image' || item.kind === 'screenshot',
  );
  if (hasImageAttachment && activeQaPreset.supportsVision !== true) {
    return {
      error: l(
        `当前模型「${activeQaPreset.label}」未启用视觉能力，请移除图片附件或在设置中开启视觉支持/切换视觉模型。`,
        `Model "${activeQaPreset.label}" does not support vision. Remove image attachments or enable vision / switch models.`,
      ),
      openPreferences: false,
    };
  }
  return null;
}

export async function loadQaDocumentTexts(params: {
  settings: ReaderSettings;
  scopedQa: boolean;
  pdfSource: PdfSource;
  loadCachedPdfDocumentText: () => Promise<string>;
  loadMineruMarkdownForSummary: () => Promise<string>;
  blockReparseEditCount: number;
  effectiveBlocks: PositionedMineruBlock[];
  summaryBlockInputs?: SummaryBlockInput[];
  l: LocalizeFn;
}): Promise<{ pdfDocumentText: string; mineruDocumentText: string }> {
  const {
    settings, scopedQa, pdfSource, loadCachedPdfDocumentText,
    loadMineruMarkdownForSummary, blockReparseEditCount, effectiveBlocks,
    summaryBlockInputs, l,
  } = params;

  let pdfDocumentText = '';
  let mineruDocumentText = '';

  const wantsMineruText =
    settings.ragSourceMode === 'mineru-preferred'
    || settings.ragSourceMode === 'mineru-markdown'
    || settings.ragSourceMode === 'hybrid'
    || settings.qaSourceMode === 'mineru-markdown';

  if (wantsMineruText) {
    // 有手动编辑时必须以结构块重建，缓存 full.md 不包含编辑结果。
    mineruDocumentText = blockReparseEditCount > 0
      ? buildMineruMarkdownDocument(effectiveBlocks)
      : await loadMineruMarkdownForSummary().catch(() => '');
  }

  if (!mineruDocumentText.trim() && effectiveBlocks.length > 0) {
    // Markdown 缓存缺失时用结构块重建，避免已有 MinerU JSON 却无法参与 RAG。
    mineruDocumentText = buildMineruMarkdownDocument(effectiveBlocks);
  }

  const wantsPdfFallback =
    settings.ragSourceMode === 'mineru-preferred' && !mineruDocumentText.trim();
  const wantsPdfText =
    settings.ragSourceMode === 'pdf-text'
    || settings.ragSourceMode === 'hybrid'
    || settings.qaSourceMode === 'pdf-text'
    || wantsPdfFallback;

  if (wantsPdfText) {
    if (!pdfSource) {
      if (!scopedQa && settings.qaSourceMode === 'pdf-text') {
        throw new Error(l('请先加载 PDF，或切换到 MinerU 内容问答。', 'Load a PDF first, or switch back to MinerU-based QA.'));
      }
    } else {
      pdfDocumentText = await loadCachedPdfDocumentText().catch(() => '');
      if (!scopedQa && settings.qaSourceMode === 'pdf-text' && !pdfDocumentText.trim()) {
        throw new Error(l(
          '当前 PDF 未提取到可用文本，请改用 MinerU 内容问答，或确认 PDF 可被本地文本层读取。',
          'No usable text was extracted from the current PDF. Use MinerU-based QA instead, or confirm the local PDF text layer is readable.',
        ));
      }
    }
  }

  const canFallBackToPdfRag =
    settings.localRagEnabled
    && (
      settings.ragSourceMode === 'mineru-preferred'
      || settings.ragSourceMode === 'hybrid'
      || settings.ragSourceMode === 'pdf-text'
    )
    && Boolean(pdfDocumentText.trim());

  if (
    !scopedQa
    && settings.qaSourceMode === 'mineru-markdown'
    && !mineruDocumentText.trim()
    && (summaryBlockInputs?.length ?? 0) === 0
    && !canFallBackToPdfRag
  ) {
    throw new Error(l('请先加载 MinerU JSON，再进行基于 MinerU 内容的文档问答。', 'Load a MinerU JSON file before starting MinerU-based document QA.'));
  }

  return { pdfDocumentText, mineruDocumentText };
}

export function buildQaPendingTurn(params: {
  currentSession: DocumentChatSession;
  currentWorkspaceId: string;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  activeQaPreset: QaModelPreset;
  qaAnswerRenderMode: DocumentChatRenderMode;
  question: string;
  baseHistoryMessages: DocumentChatMessage[];
  turnAttachments: DocumentChatAttachment[];
  locale: 'zh-CN' | 'en-US';
}): {
  nextMessages: DocumentChatMessage[];
  nextAssistantMessage: DocumentChatMessage;
  pendingSession: DocumentChatSession;
} {
  const {
    currentSession, currentWorkspaceId, qaScopeMode, qaScopePaperIds,
    activeQaPreset, qaAnswerRenderMode, question, baseHistoryMessages,
    turnAttachments, locale,
  } = params;

  // 在 selected / library 范围发起新会话时，自动归属到跨文献全局会话。
  const resolvedScopeType: QaSessionScopeType =
    currentSession.messages.length === 0 && (qaScopeMode === 'selected' || qaScopeMode === 'library')
      ? 'global'
      : (currentSession.scopeType === 'global' ? 'global' : 'paper');
  const resolvedWorkspaceId =
    resolvedScopeType === 'global'
      ? null
      : (currentSession.workspaceId || currentWorkspaceId);

  const nextUserMessage = createChatMessage('user', question, {
    attachments: turnAttachments,
    modelId: activeQaPreset.id,
    modelLabel: activeQaPreset.label,
  });
  const nextMessages: DocumentChatMessage[] = [...baseHistoryMessages, nextUserMessage];
  const nextAssistantMessage = createChatMessage('assistant', '', {
    modelId: activeQaPreset.id,
    modelLabel: activeQaPreset.label,
    renderMode: qaAnswerRenderMode,
  });
  const pendingSession: DocumentChatSession = {
    ...currentSession,
    scopeType: resolvedScopeType,
    workspaceId: resolvedWorkspaceId,
    presetId: activeQaPreset.id,
    ragScopeMode: qaScopeMode,
    ragScopePaperIds: qaScopePaperIds,
    title:
      currentSession.messages.length > 0 && currentSession.title?.trim()
        ? currentSession.title
        : buildQaSessionTitle(locale, nextMessages),
    createdAt: currentSession.createdAt || nextUserMessage.createdAt,
    updatedAt: nextAssistantMessage.createdAt,
    messages: [...nextMessages, nextAssistantMessage],
  };

  return { nextMessages, nextAssistantMessage, pendingSession };
}

export function computeQaTokenBudget(params: {
  activeQaPreset: QaModelPreset;
  nextMessages: DocumentChatMessage[];
  directiveContext: string;
  question: string;
  l: LocalizeFn;
  activeSkillId?: string | null;
  selectedExcerpt?: string | { text: string } | null;
  additionalInstructions?: string;
  adaptiveRetrievalEnabled?: boolean;
  answerRenderMode?: DocumentChatRenderMode;
  responseLanguage?: string;
  scopeMode?: ReaderQaScopeMode;
}): number | undefined {
  const { activeQaPreset, nextMessages, directiveContext, question, l } = params;
  // 模型上下文预算：仅在填写 contextWindow 时装箱；未填写时交由服务端处理。
  const contextWindow = Number(activeQaPreset.contextWindow) || 0;
  if (contextWindow <= 0) return undefined;
  const outputTokens = Number(activeQaPreset.maxOutputTokens) > 0
    ? Number(activeQaPreset.maxOutputTokens) : Math.min(4096, Math.floor(contextWindow * 0.25));
  const historyTokens = estimateTextTokens(
    nextMessages.slice(-12).map((message) => message.content).join('\n'),
  );
  const buildSystem = params.answerRenderMode === 'html' ? buildHtmlVisualQaPrompt : buildMarkdownQaPrompt;
  const systemTokens = estimateTextTokens(buildSystem({
    responseLanguage: params.responseLanguage,
    additionalInstructions: params.additionalInstructions,
    adaptiveRetrieval: { enabled: params.adaptiveRetrievalEnabled },
  }, getQaResearchSkill(params.activeSkillId)));
  const selection = typeof params.selectedExcerpt === 'string' ? params.selectedExcerpt : params.selectedExcerpt?.text ?? '';
  const directiveTokens = estimateTextTokens(directiveContext);
  const toolSchemaAllowance = params.adaptiveRetrievalEnabled
    ? estimateTextTokens(JSON.stringify(getToolDefinitions({ scopeMode: params.scopeMode }))) : 0;
  // buildQaMessages folds the question into the last user message.
  const lastMessage = nextMessages[nextMessages.length - 1];
  const questionTokens = lastMessage?.role === 'user' && lastMessage?.content === question
    ? 0 : estimateTextTokens(question);
  const envelopeAllowance = 128 + nextMessages.slice(-12).length * 8;
  const tokenBudget = contextWindow - outputTokens - historyTokens - questionTokens - systemTokens -
    estimateTextTokens(selection) - directiveTokens - toolSchemaAllowance - envelopeAllowance;
  if (tokenBudget <= 0) {
    throw new Error(l(
      '提示、历史消息和输出预算已占满模型上下文窗口，请缩短问题或降低最大输出长度。',
      'The prompt, history, and output budget already fill the model context window. Shorten the question or lower the max output tokens.',
    ));
  }
  return tokenBudget;
}

export function formatQaSuccessStatus(params: {
  qaContext: DocumentChatQaContext;
  directiveSummaryLabels: string[];
  l: LocalizeFn;
}): string {
  const { qaContext, directiveSummaryLabels, l } = params;
  const baseStatus = formatQaContextStatus(qaContext, l);
  const skippedTitles = qaContext?.skippedPaperTitles ?? [];
  const budgetSkipped = qaContext?.budgetSkippedCount ?? 0;
  const extras = [
    ...(directiveSummaryLabels.length > 0
      ? [l(`已注入 ${directiveSummaryLabels.join(' ')}`, `Pinned ${directiveSummaryLabels.join(' ')}`)]
      : []),
    ...(skippedTitles.length > 0
      ? [l(`已跳过：${skippedTitles.join('、')}`, `Skipped: ${skippedTitles.join(', ')}`)]
      : []),
    ...(budgetSkipped > 0
      ? [l(`预算截去 ${budgetSkipped} 条证据`, `${budgetSkipped} evidence section(s) dropped by budget`)]
      : []),
  ];
  return extras.length > 0 ? `${baseStatus} · ${extras.join(' · ')}` : baseStatus;
}

export function createQaAdaptiveStreamTracker(params: {
  sessionId: string;
  messageId: string;
  fallbackQaContext: DocumentChatQaContext;
  defaultMaxRounds: number;
  initialRetrievalMeta?: Partial<RagRetrievalTraceMetadata>;
  isRequestCurrent: () => boolean;
  getAssistantMessage: () => DocumentChatMessage;
  setAssistantMessage: (next: DocumentChatMessage) => void;
  resetStreamedAnswer: () => void;
}) {
  const {
    sessionId, messageId, fallbackQaContext, defaultMaxRounds, initialRetrievalMeta,
    isRequestCurrent, getAssistantMessage, setAssistantMessage, resetStreamedAnswer,
  } = params;

  let currentRetrievalRound = 0;
  let currentRetrievalMaxRounds = 0;
  let currentRetrievalSteps: QaRetrievalStep[] = [];
  let currentRetrievalDraftNotes: Array<{ round: number; text: string }> = [];
  let currentChapterProgress: QaSynthesisChapterProgress[] = [];
  let finalRetrievalTrace: QaRetrievalTrace | undefined;

  const updateStreamingCitations = (
    citations: DocumentChatCitation[],
    qaContextPatch?: Record<string, unknown>,
  ) => {
    if (!isRequestCurrent()) return;
    const current = getAssistantMessage();
    const baseContext = current.qaContext ?? fallbackQaContext;
    const nextQaContext = qaContextPatch ? { ...baseContext, ...qaContextPatch } : baseContext;
    setAssistantMessage({ ...current, citations, qaContext: nextQaContext });
    readerQaStreamStore.updateMeta(sessionId, messageId, {
      citations,
      retrievalCitations: citations,
      qaContext: nextQaContext,
    });
  };

  return {
    onRoundStart: (round: number, maxRounds: number) => {
      if (!isRequestCurrent()) return;
      currentRetrievalRound = round; currentRetrievalMaxRounds = maxRounds;
      readerQaStreamStore.updateMeta(sessionId, messageId, { retrievalRound: round, retrievalMaxRounds: maxRounds });
    },
    onToolStep: (step: QaRetrievalStep) => {
      if (!isRequestCurrent()) return;
      const index = currentRetrievalSteps.findIndex((item) => item.id === step.id && item.round === step.round);
      currentRetrievalSteps = index < 0 ? [...currentRetrievalSteps, step]
        : currentRetrievalSteps.map((item, idx) => (idx === index ? step : item));
      readerQaStreamStore.updateMeta(sessionId, messageId, {
        retrievalSteps: currentRetrievalSteps, retrievalActiveTool: step.status === 'running' ? step.tool : null,
      });
    },
    onSynthesisChapterProgress: (event: QaSynthesisChapterProgress) => {
      if (!isRequestCurrent()) return;
      currentChapterProgress = upsertSynthesisChapterProgress(currentChapterProgress, event);
      const liveTrace = mergeRetrievalMetaIntoTrace(
        buildSynthesisChapterProgressTrace({
          existingTrace: finalRetrievalTrace, round: currentRetrievalRound,
          maxRounds: currentRetrievalMaxRounds, steps: currentRetrievalSteps,
          roundNotes: currentRetrievalDraftNotes,
          evidenceCount: getAssistantMessage().citations?.length ?? 0,
          event, chapterProgress: currentChapterProgress,
        }),
        initialRetrievalMeta,
      );
      readerQaStreamStore.updateMeta(sessionId, messageId, {
        retrievalRound: event.chapterIndex, retrievalMaxRounds: event.totalChapters, retrievalTrace: liveTrace,
      });
    },
    onCitationsSnapshot: updateStreamingCitations,
    onDraftTextToStep: (round: number, text: string) => {
      if (!isRequestCurrent()) return;
      currentRetrievalDraftNotes = [...currentRetrievalDraftNotes, { round, text: text.slice(0, 400) }];
      const draftTrace: QaRetrievalTrace = mergeRetrievalMetaIntoTrace({
        ...(finalRetrievalTrace ?? {
          mode: 'adaptive',
          roundsUsed: currentRetrievalRound || round,
          maxRounds: currentRetrievalMaxRounds || defaultMaxRounds,
          toolCallCount: currentRetrievalSteps.length,
          totalEvidenceCount: getAssistantMessage().citations?.length ?? 0,
          totalDurationMs: 0,
          steps: currentRetrievalSteps,
          roundNotes: [],
        }),
        steps: currentRetrievalSteps,
        roundNotes: currentRetrievalDraftNotes,
        ...(currentChapterProgress.length > 0 ? { chapterProgress: currentChapterProgress } : {}),
      }, initialRetrievalMeta);
      resetStreamedAnswer();
      readerQaStreamStore.update(sessionId, messageId, '', {
        retrievalDraftNotes: currentRetrievalDraftNotes,
        retrievalTrace: draftTrace,
      });
    },
    onRetrievalDone: ({
      finalCitations,
      retrievalTrace,
      fallbackReason,
      provenanceSummary,
    }: {
      finalCitations?: DocumentChatCitation[];
      retrievalTrace?: QaRetrievalTrace;
      fallbackReason?: string;
      provenanceSummary?: QaRetrievalTrace['provenanceSummary'];
    }) => {
      if (!isRequestCurrent()) return;
      if (finalCitations) updateStreamingCitations(finalCitations);
      if (retrievalTrace) {
        finalRetrievalTrace = mergeRetrievalMetaIntoTrace({
          ...retrievalTrace,
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(provenanceSummary ? { provenanceSummary } : {}),
          ...(currentChapterProgress.length > 0 ? { chapterProgress: currentChapterProgress } : {}),
        }, initialRetrievalMeta);
        setAssistantMessage({ ...getAssistantMessage(), retrievalTrace: finalRetrievalTrace });
        readerQaStreamStore.updateMeta(sessionId, messageId, {
          retrievalTrace: finalRetrievalTrace,
          retrievalSteps: finalRetrievalTrace.steps,
          retrievalRound: finalRetrievalTrace.roundsUsed,
          retrievalMaxRounds: finalRetrievalTrace.maxRounds,
        });
      }
    },
  };
}

const qaSessionPersistenceQueues = new Map<string, Promise<void>>();

export function enqueueQaSessionPersistence(sessionId: string, persist: () => Promise<unknown>): void {
  const previous = qaSessionPersistenceQueues.get(sessionId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => persist())
    .catch((persistError) => { console.warn('Failed to persist QA session to SQLite', persistError); })
    .then(() => undefined);
  qaSessionPersistenceQueues.set(sessionId, next);
  void next.finally(() => {
    if (qaSessionPersistenceQueues.get(sessionId) === next) qaSessionPersistenceQueues.delete(sessionId);
  });
}
