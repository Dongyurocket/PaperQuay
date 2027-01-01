import { defaultResearchPrompt, findResearchPlaceholder } from '../readerQaResearchUi';
import { attachmentSource, canUseOriginal } from '../readerAttachments';
import { useCallback } from 'react';
import { getAppSettingsSecretsSnapshot } from '../../../app/settings/appSettingsCache';
import { getQaResearchSkill, parseQaResearchSkillCommand } from '../../../shared/qaResearchSkills.cjs';
import { auditQaAssistantResponse, normalizeQaResearchCard } from '../readerQaEvidenceAudit';
import * as desktopService from '../../../services/desktop';
import { buildReaderRagDocumentKey, buildSynthesisSources, trimDocumentTextToTokenBudget } from '../readerRag';
import { expandQuickTemplateCommand, resolveQaDirectives } from '../readerQaCommands';
import { askDocumentOpenAICompatibleStream } from '../../../services/qa';
import { rewriteQaQueryIfNeeded } from '../../../services/qaQueryRewrite';
import { ragRetrieveKeywordChunksWithDiagnostics } from '../../../services/rag';
import * as localRagService from '../../../services/localRag';
import {
  resolveLocalRag,
  resolveScopedLocalRag,
  type LocalRagResolutionWithMeta,
  type ScopedRagDocument,
} from '../../../services/localRag';
import { buildMineruMarkdownDocument, extractPdfTextByPdfJs } from '../../../services/summarySource';
import { buildAdaptiveRetrievalOptions } from '../adaptiveQaPayload';
import { getReaderQaTabSnapshot, hasReaderQaTab, useReaderQaStore } from '../../../stores/useReaderQaStore';
import type {
  DocumentChatAttachment, DocumentChatMessage, LockedSectionContextPrefix, QaRetrievalMode,
  RagDocumentOutlineTreeResponse, RagOutlineTreeNode, RagRetrievalRangeFilter, RagRetrievalResult,
  ReaderQaScopeMode, SelectedQaChapterScope,
} from '../../../types/reader';
import { createQaSession } from '../documentReaderShared';
import { removeFailedQaAssistantPlaceholder } from '../documentReaderQaSessions';
import { createNativeLibraryWorkspaceItem, getModelRuntimeConfig } from '../readerShared';
import { buildScopedRagLibraryItems, describeScopedRagFailure, loadScopedRagDocuments } from '../readerQaScope';
import { buildQaContext } from '../readerQaContext';
import { awaitQaRequest } from '../readerQaAbort';
import { buildStreamedQaSession, readerQaStreamStore, resolveCommittedQaSessionBase, resolveReaderQaStreamAbortCleanup } from '../readerAssistantSidebarProps';
import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';
import type { ReaderSummaryApi } from './useReaderSummary';
import type { QaSessionsApi } from './useQaSessions';
import {
  applyLockedSectionToQaPayload, attachRetrievalMetadataToQaContext,
  buildQaEmbeddingConfig, buildQaPendingTurn, buildQaRerankConfig,
  computeQaTokenBudget, createQaAdaptiveStreamTracker,
  enrichCitationsWithRequestAttachmentSnapshot,
  extractRetrievalTraceMetadata, formatQaSuccessStatus, loadQaDocumentTexts, resetQaRetrievalUi,
  resolveLongDocTurnMeta, resolveLongDocTurnScopeAndPrefix, resolveQaQueryWithShortCircuit,
  shouldEnableQaSynthesisMapReduce, validateQaTurnPreconditions,
  type QaRequestAttachmentSnapshot,
} from './qaHookHelpers';

export function useQaStreaming(
  state: ReaderTabState,
  documentApi: ReaderDocumentApi,
  summaryApi: ReaderSummaryApi,
  sessionsApi: QaSessionsApi,
) {
  const {
    activeQaPreset, activeQaSession, activeResearchSkillId, setActiveResearchSkillId, annotations, currentDocument, embeddingApiKey,
    forceSaveCurrentPaperHistoryRef, lRef, libraryStorageDir, loadLibraryPreviewBlocks,
    localeRef, notePaperCandidates, notes, onOpenPreferences, pdfSource, readerApiConfig,
    qaAbortControllersRef, qaAnswerRenderMode, qaAttachments, qaConfigured,
    qaHistoryGenerationRef, qaHistoryReadyWorkspaceRef, qaInput, qaRagEnabled,
    qaReasoningEffort, qaRetrievalMode, qaRunningSessionIds, qaScopeDocumentsRef,
    qaScopeMode, qaScopePaperIds, selectedExcerpt, selectedQaSessionId,
    setQaAttachments, setQaDraftsBySessionId, setQaError, setQaInput,
    setQaRunningSessionIds, setRetrievalCitations, setRetrievalMaxRounds,
    setRetrievalRound, setRetrievalSteps, setRetrievalTrace, setSelectedQaSessionId,
    setStatusMessage, settings, tabId,
  } = state;
  const { blockReparse, loadCachedPdfDocumentText, summaryBlockInputs } = documentApi;
  const { loadMineruMarkdownForSummary } = summaryApi;
  const { findSessionById, persistSessionToSqlite, removePlaceholderInLocalState, upsertSessionInLocalState } = sessionsApi;

  const resolveQaRequest = useCallback(
    async (
      question: string,
      options?: {
        tokenBudget?: number;
        signal?: AbortSignal;
        historyMessages?: DocumentChatMessage[];
        rangeFilter?: RagRetrievalRangeFilter | null;
        lockedSection?: LockedSectionContextPrefix | null;
        chapterScopeLabels?: string[];
      },
    ) => {
      const ragEnabledForQa =
        canUseOriginal(currentDocument) && qaRagEnabled && settings.localRagEnabled && settings.ragSourceMode !== 'off';
      // 关闭本地 RAG 时自动将生效范围回退到当前文献，避免范围选择器隐藏后停留在 selected/library 锁死。
      const effectiveQaScopeMode: ReaderQaScopeMode = ragEnabledForQa ? qaScopeMode : 'current';
      const effectiveRetrievalMode: QaRetrievalMode =
        qaRetrievalMode ?? settings.qaRetrievalMode ?? 'single';
      const adaptiveSeedTopK =
        effectiveQaScopeMode === 'current'
          ? Math.min(4, settings.localRagTopK)
          : effectiveQaScopeMode === 'selected'
            ? 2
            : 6;
      const budgetTopK = options?.tokenBudget === undefined
        ? settings.localRagTopK : Math.max(1, Math.floor(options.tokenBudget / 400));
      const retrievalSettings = {
        ...settings,
        localRagTopK: Math.min(settings.localRagTopK, budgetTopK,
          effectiveRetrievalMode === 'adaptive' ? adaptiveSeedTopK : settings.localRagTopK),
      };
      const scopedQa = effectiveQaScopeMode !== 'current';
      let documentTextsPromise: Promise<{ pdfDocumentText: string; mineruDocumentText: string }> | null = null;
      const ensureDocumentTexts = () => {
        if (!documentTextsPromise) {
          documentTextsPromise = loadQaDocumentTexts({
            settings, scopedQa, pdfSource, loadCachedPdfDocumentText, loadMineruMarkdownForSummary,
            blockReparseEditCount: blockReparse.editCount, effectiveBlocks: blockReparse.effectiveBlocks,
            summaryBlockInputs, l: lRef.current,
          });
        }
        return documentTextsPromise;
      };

      const { configured: embeddingConfigured, config: embedding } = buildQaEmbeddingConfig(settings, embeddingApiKey);
      const rerankApiKey = readerApiConfig?.rerankApiKey?.trim() || getAppSettingsSecretsSnapshot()?.rerankApiKey || '';
      const rerankConfig = buildQaRerankConfig(settings, rerankApiKey, activeQaPreset);

      // 决策 D3 + R3/R4 强信号短路：单轮与自适应模式均启用多轮指代改写，但含显式公式/图表/章节或强 BM25 时短路。
      let retrievalQuestion = question;
      let rewrittenQuery: string | undefined;
      let queryRewriteSkippedReason: string | undefined;
      if (ragEnabledForQa && embeddingConfigured && activeQaPreset && options?.historyMessages?.length) {
        const queryDecision = await resolveQaQueryWithShortCircuit({
          question,
          history: options.historyMessages.map((msg) => ({ role: msg.role, content: msg.content })),
          enabled: settings.qaQueryRewriteEnabled,
          canProbeLexical: effectiveQaScopeMode === 'current' && Boolean(currentDocument) && currentDocument?.ragEnabled !== false,
          probeLexical: currentDocument
            ? async () => {
                const probe = await ragRetrieveKeywordChunksWithDiagnostics({
                  documentKey: buildReaderRagDocumentKey(currentDocument),
                  queryText: question,
                  topK: 4,
                  ...(options?.rangeFilter ?? {}),
                });
                return { strong: Boolean(probe.strongLexicalSignal), reason: probe.strongLexicalReason ?? null };
              }
            : undefined,
          rewrite: () => rewriteQaQueryIfNeeded({
            question,
            history: options.historyMessages!.map((msg) => ({ role: msg.role, content: msg.content })),
            enabled: settings.qaQueryRewriteEnabled,
            llmOptions: {
              baseUrl: activeQaPreset.baseUrl,
              apiKey: activeQaPreset.apiKey.trim(),
              model: activeQaPreset.model,
              apiMode: activeQaPreset.apiMode,
              paperTitle: effectiveQaScopeMode === 'current' ? currentDocument?.title : undefined,
            },
            signal: options?.signal,
          }),
        });
        retrievalQuestion = queryDecision.retrievalQuestion;
        rewrittenQuery = queryDecision.rewrittenQuery;
        queryRewriteSkippedReason = queryDecision.shortCircuitReason;
      }

      if (effectiveQaScopeMode !== 'current') {
        if (effectiveQaScopeMode === 'selected' && qaScopePaperIds.length === 0) {
          throw new Error(lRef.current('请至少选择一篇文献，或切回当前文献范围。', 'Select at least one paper, or switch back to the current paper scope.'));
        }
        if (!embeddingConfigured) {
          throw new Error(lRef.current('选定文献 / 全库问答需要配置 Embedding 模型；请先在设置中完成配置，或切回当前文献。', 'Selected-paper and whole-library QA require an embedding configuration. Configure it in Settings, or switch back to the current paper.'));
        }

        let currentScopedDocument: ScopedRagDocument | undefined;
        if (effectiveQaScopeMode === 'selected' && currentDocument && qaScopePaperIds.includes(currentDocument.itemKey)) {
          const currentReady = blockReparse.editCount === 0 && typeof localRagService.probeLocalRagReadySources === 'function'
            ? (await localRagService.probeLocalRagReadySources({
                item: currentDocument, settings: retrievalSettings, embedding, signal: options?.signal,
                hasMineruBlocks: blockReparse.effectiveBlocks.length > 0,
              })).ready
            : false;
          const texts = currentReady ? { mineruDocumentText: '', pdfDocumentText: '' } : await ensureDocumentTexts();
          currentScopedDocument = { item: currentDocument, mineruBlocks: blockReparse.effectiveBlocks, ...texts };
        }
        const { documents, missing } = effectiveQaScopeMode === 'selected'
          ? await loadScopedRagDocuments({
              papers: notePaperCandidates,
              paperIds: qaScopePaperIds,
              currentDocument: currentScopedDocument,
              storageDir: libraryStorageDir,
              ragSourceMode: settings.ragSourceMode,
              cache: qaScopeDocumentsRef.current,
              signal: options?.signal,
              deps: {
                createItem: (paper) => createNativeLibraryWorkspaceItem(paper, libraryStorageDir),
                loadLibraryPreviewBlocks,
                readLocalBinaryFile: desktopService.readLocalBinaryFile,
                extractPdfTextByPdfJs,
                buildMineruMarkdownDocument,
              },
            })
          : { documents: [], missing: [] };
        const libraryItems = effectiveQaScopeMode === 'library'
          ? buildScopedRagLibraryItems(notePaperCandidates, (paper) => createNativeLibraryWorkspaceItem(paper, libraryStorageDir))
          : [];
        const scoped = await resolveScopedLocalRag({
          scope: { mode: effectiveQaScopeMode, paperIds: qaScopePaperIds },
          documents,
          libraryItems,
          settings: retrievalSettings,
          embedding,
          question: retrievalQuestion,
          excerptText: selectedExcerpt?.text,
          tokenBudget: options?.tokenBudget,
          signal: options?.signal,
          rangeFilter: options?.rangeFilter,
          rerank: rerankConfig,
          enableXrefExpansion: true,
          enableAutoMerge: true,
          contextBoundary: 'section',
        });
        const skippedDocuments = [...missing, ...scoped.skippedDocuments];

        if (scoped.resolution.kind === 'retrieved') {
          return {
            blocks: [],
            documentText: scoped.resolution.documentText,
            qaContext: attachRetrievalMetadataToQaContext(
              buildQaContext({
                origin: 'local-rag',
                rag: scoped.resolution,
                skippedPaperTitles: skippedDocuments.map((entry) => entry.title),
                scopeMode: effectiveQaScopeMode,
                rewrittenQuery,
              }),
              scoped.resolution,
              { queryRewriteSkippedReason },
            ),
            citations: scoped.resolution.citations,
            retrievals: scoped.resolution.retrievals,
          };
        }

        // 多文献范围没有“当前文献全文”可退；明确失败原因，避免拿当前文献冒充范围答案。
        throw new Error(describeScopedRagFailure({ ...scoped, skippedDocuments }, lRef.current));
      }

      const skippedPaperTitles: string[] = [];
      let ragResolution: LocalRagResolutionWithMeta = ragEnabledForQa
        ? { kind: 'missing-embedding-config' as const }
        : { kind: 'disabled' as const };

      if (currentDocument?.ragEnabled === false) {
        ragResolution = { kind: 'excluded' };
      } else if (ragEnabledForQa && currentDocument && embeddingConfigured) {
        const ragBaseInput = {
          item: currentDocument, settings: retrievalSettings, embedding, question: retrievalQuestion,
          excerptText: selectedExcerpt?.text, mineruBlocks: blockReparse.effectiveBlocks,
          tokenBudget: options?.tokenBudget, signal: options?.signal, rangeFilter: options?.rangeFilter,
          rerank: rerankConfig, enableXrefExpansion: true, enableAutoMerge: true, contextBoundary: 'section' as const,
        };
        if (blockReparse.editCount === 0) {
          // SQLite RAG 已就绪时直接走本地索引检索，跳过 full.md 全书加载/重建与 20,000 块分块。
          ragResolution = await resolveLocalRag({
            ...ragBaseInput, mineruDocumentText: '', pdfDocumentText: '',
            skipFullTextWhenReady: true, hasMineruBlocks: blockReparse.effectiveBlocks.length > 0,
          });
        }
        if (blockReparse.editCount > 0 || ragResolution.kind === 'no-sources') {
          const { pdfDocumentText, mineruDocumentText } = await ensureDocumentTexts();
          ragResolution = await resolveLocalRag({ ...ragBaseInput, mineruDocumentText, pdfDocumentText });
        }

        if (ragResolution.kind === 'retrieved') {
          const baseQaContext = attachRetrievalMetadataToQaContext(
            buildQaContext({
              origin: 'local-rag',
              rag: ragResolution,
              skippedPaperTitles,
              scopeMode: 'current',
              rewrittenQuery,
            }),
            ragResolution,
            { queryRewriteSkippedReason },
          );
          const lockedApplied = applyLockedSectionToQaPayload({
            documentText: ragResolution.documentText,
            citations: ragResolution.citations,
            retrievals: ragResolution.retrievals,
            qaContext: baseQaContext,
            lockedSection: options?.lockedSection,
            chapterScopeLabels: options?.chapterScopeLabels,
          });
          return {
            blocks: [],
            documentText: lockedApplied.documentText,
            qaContext: lockedApplied.qaContext,
            citations: lockedApplied.citations,
            retrievals: lockedApplied.retrievals,
          };
        }
      }

      const { pdfDocumentText, mineruDocumentText } = await ensureDocumentTexts();
      const pdfText = trimDocumentTextToTokenBudget(pdfDocumentText, options?.tokenBudget);
      if (settings.qaSourceMode === 'pdf-text') {
        return {
          blocks: pdfText.text.trim() ? [] : summaryBlockInputs,
          documentText: pdfText.text,
          qaContext: {
            ...buildQaContext({ origin: 'pdf-text', rag: ragResolution, scopeMode: 'current' }),
            ...(pdfText.truncated ? { budgetSkippedCount: 1 } : {}),
          },
          citations: [],
          retrievals: [] as RagRetrievalResult[],
        };
      }

      const mineruText = trimDocumentTextToTokenBudget(mineruDocumentText, options?.tokenBudget);
      return {
        blocks: mineruText.text.trim() ? [] : summaryBlockInputs,
        documentText: mineruText.text,
        qaContext: {
          ...buildQaContext({ origin: 'mineru-markdown', rag: ragResolution, scopeMode: 'current' }),
          ...(mineruText.truncated ? { budgetSkippedCount: 1 } : {}),
        },
        citations: [],
        retrievals: [] as RagRetrievalResult[],
      };
    },
    [
      activeQaPreset, blockReparse.editCount, blockReparse.effectiveBlocks, currentDocument,
      embeddingApiKey, lRef, libraryStorageDir, loadCachedPdfDocumentText, loadLibraryPreviewBlocks,
      loadMineruMarkdownForSummary, notePaperCandidates, pdfSource, qaRagEnabled, qaRetrievalMode,
      qaScopeDocumentsRef, qaScopeMode, qaScopePaperIds, readerApiConfig?.rerankApiKey,
      selectedExcerpt?.text, settings, summaryBlockInputs,
    ],
  );

  const submitQaTurn = useCallback(
    async (params: {
      rawInput: string;
      baseHistoryMessages: DocumentChatMessage[];
      turnAttachments: DocumentChatAttachment[];
      clearComposer: boolean;
      selectedChapters?: SelectedQaChapterScope[];
      outlineNodes?: RagOutlineTreeNode[];
      onAccepted?: () => void;
    }) => {
      const customResearchSkills = settings.qaCustomResearchSkills ?? [];
      const parsedSkill = parseQaResearchSkillCommand(params.rawInput, customResearchSkills);
      const turnSkill = parsedSkill.skill ?? getQaResearchSkill(activeResearchSkillId, customResearchSkills);
      if (parsedSkill.skill) setActiveResearchSkillId(parsedSkill.skill.id);
      if (turnSkill && turnSkill.inputPolicy === 'required' && (!parsedSkill.question.trim() || findResearchPlaceholder(parsedSkill.question, turnSkill))) {
        setQaError(lRef.current(
          `「${turnSkill.label}」需要你输入具体素材或问题：${turnSkill.inputPlaceholder ?? '请补充内容后再发送。'}`,
          `"${turnSkill.labelEn}" needs your input first: ${turnSkill.inputPlaceholderEn ?? 'Add details before sending.'}`,
        ));
        return;
      }
      const fallbackSkillPrompt = turnSkill ? defaultResearchPrompt(turnSkill, lRef.current) : '';
      const expandedTemplate = expandQuickTemplateCommand(
        parsedSkill.question || fallbackSkillPrompt,
        settings.qaQuickTemplates ?? [],
      );
      const question = expandedTemplate.expanded.trim();
      if (!currentDocument || !question) return;
      const effectiveScope = canUseOriginal(currentDocument) && qaRagEnabled && settings.localRagEnabled && settings.ragSourceMode !== 'off' ? qaScopeMode : 'current';
      const requestAttachmentSnapshot: QaRequestAttachmentSnapshot = Object.freeze({
        ...attachmentSource(currentDocument),
        paperId: currentDocument.itemKey,
        scopeMode: effectiveScope,
      });
      if (turnSkill && !turnSkill.allowedScopes.includes(effectiveScope)) {
        setQaError(lRef.current(
          `「${turnSkill.label}」不支持当前范围，请在模式状态条切换到允许的检索范围。`,
          `"${turnSkill.labelEn}" requires a different scope. Switch scope in the research mode bar.`,
        ));
        return;
      }

      const validationIssue = validateQaTurnPreconditions({
        activeQaPreset,
        qaConfigured,
        turnAttachments: params.turnAttachments,
        l: lRef.current,
      });
      if (validationIssue || !activeQaPreset) {
        if (validationIssue) setQaError(validationIssue.error);
        if (validationIssue?.openPreferences) onOpenPreferences();
        return;
      }

      const currentSession = activeQaSession ?? createQaSession(localeRef.current, {
        scopeType: qaScopeMode === 'selected' || qaScopeMode === 'library' ? 'global' : 'paper',
        workspaceId: qaScopeMode === 'selected' || qaScopeMode === 'library' ? null : currentDocument.workspaceId,
        presetId: activeQaPreset.id,
        ragScopeMode: qaScopeMode,
        ragScopePaperIds: qaScopePaperIds,
      });
      if (qaRunningSessionIds.includes(currentSession.id)) {
        setQaError(lRef.current('当前会话正在回复，请等待完成后再发送。', 'This chat is already replying. Wait for it to finish before sending again.'));
        return;
      }

      const { nextMessages, nextAssistantMessage, pendingSession } = buildQaPendingTurn({
        currentSession,
        currentWorkspaceId: currentDocument.workspaceId,
        qaScopeMode,
        qaScopePaperIds,
        activeQaPreset,
        qaAnswerRenderMode,
        question,
        baseHistoryMessages: params.baseHistoryMessages,
        turnAttachments: params.turnAttachments,
        locale: localeRef.current,
      });
      if (turnSkill) {
        nextAssistantMessage.researchSkill = {
          id: turnSkill.id, version: turnSkill.version, label: turnSkill.label, labelEn: turnSkill.labelEn,
        };
      }

      upsertSessionInLocalState(pendingSession);
      // 立即将已提交的用户问题持久化到 SQLite（自动过滤空 assistant 占位）。
      persistSessionToSqlite(pendingSession, { pruneRemovedMessages: false });
      setSelectedQaSessionId(currentSession.id);
      if (params.clearComposer) {
        params.onAccepted?.();
        setQaInput('');
        setQaAttachments([]);
        setQaDraftsBySessionId((drafts) => {
          if (!drafts[currentSession.id]) return drafts;
          const next = { ...drafts };
          delete next[currentSession.id];
          return next;
        });
      }
      setQaRunningSessionIds((current) =>
        current.includes(currentSession.id) ? current : [...current, currentSession.id],
      );
      setQaError('');
      resetQaRetrievalUi({
        setRetrievalTrace, setRetrievalRound, setRetrievalMaxRounds, setRetrievalSteps, setRetrievalCitations,
      });

      const requestGeneration = qaHistoryGenerationRef.current;
      const controller = new AbortController();
      qaAbortControllersRef.current.set(currentSession.id, controller);
      const isTabAlive = () => hasReaderQaTab(tabId);
      const isRequestCurrent = () =>
        !controller.signal.aborted && isTabAlive() &&
        qaHistoryGenerationRef.current === requestGeneration &&
        qaHistoryReadyWorkspaceRef.current === currentDocument.workspaceId;
      let streamedAnswer = '';
      let streamedThinking = '';
      let thinkingStartedAt: number | null = null;
      let thinkingFinishedAt: number | null = null;
      // Enriched with qaContext/citations once the request resolves; deltas never rebuild it.
      let streamAssistantMessage: DocumentChatMessage = nextAssistantMessage;
      const commitStreamedAnswer = (answer: string) => {
        if (turnSkill?.outputMode === 'structured-card') answer = normalizeQaResearchCard(answer);
        const evidenceAudit = auditQaAssistantResponse({
          content: answer,
          citations: streamAssistantMessage.citations,
          qaContext: streamAssistantMessage.qaContext,
          skillId: turnSkill?.id,
          retrievalMode: streamAssistantMessage.retrievalTrace?.fallbackReason ||
            streamAssistantMessage.retrievalTrace?.stopReason === 'fallback-single'
            ? 'single' : streamAssistantMessage.retrievalTrace?.mode ?? 'single',
          recommendedRetrievalMode: turnSkill?.recommendedRetrievalMode,
        });
        if (streamAssistantMessage.retrievalTrace?.provenanceSummary) {
          evidenceAudit.provenanceSummary = streamAssistantMessage.retrievalTrace.provenanceSummary;
        }
        streamAssistantMessage = {
          ...streamAssistantMessage,
          locatorState: evidenceAudit.locatorState,
          ...(turnSkill ? { evidenceAudit } : {}),
        };
        streamedAnswer = answer;
        const durationMs =
          thinkingStartedAt !== null
            ? Math.max(0, (thinkingFinishedAt ?? Date.now()) - thinkingStartedAt)
            : undefined;
        const latestSession = typeof findSessionById === 'function'
          ? findSessionById(pendingSession.id)
          : pendingSession;
        const committedBase = resolveCommittedQaSessionBase(pendingSession, latestSession);
        if (!committedBase) return;
        const committedSession = buildStreamedQaSession(
          committedBase, nextMessages, streamAssistantMessage, answer, Date.now(),
          streamedThinking.trim() ? { thinking: streamedThinking, thinkingDurationMs: durationMs } : undefined,
        );
        if (isTabAlive()) upsertSessionInLocalState(committedSession);
        // 无论当前 Tab 是否激活（含后台 Tab），流式完成 commit 后立即落盘 SQLite，并更新轻态 localStorage 选中状态。
        persistSessionToSqlite(committedSession, { pruneRemovedMessages: true });
        if (isTabAlive()) forceSaveCurrentPaperHistoryRef.current();
      };

      try {
        // 解析轻量确定性指令：@page N / @chapter <q> / @refs / @notes / @annotations
        let cachedPdfTextForDirective = '';
        if (/@(?:page|p|chapter|section|章|refs|references)\b/i.test(question) && pdfSource) {
          cachedPdfTextForDirective = await loadCachedPdfDocumentText().catch(() => '');
        }
        const outlineTreeSnapshot: RagDocumentOutlineTreeResponse | null =
          !params.outlineNodes?.length &&
          desktopService.isDesktopBridgeAvailable?.() &&
          typeof desktopService.getRagDocumentOutlineTree === 'function' &&
          canUseOriginal(currentDocument) && currentDocument.ragEnabled !== false
            ? await desktopService.getRagDocumentOutlineTree({ documentKey: buildReaderRagDocumentKey(currentDocument), limit: 200 }).catch(() => null)
            : null;
        const directiveResolution = resolveQaDirectives({
          input: question, blocks: blockReparse.effectiveBlocks, pdfDocumentText: cachedPdfTextForDirective,
          notes, annotations, outlineNodes: params.outlineNodes?.length ? params.outlineNodes : (outlineTreeSnapshot?.nodes ?? []),
          contextWindow: activeQaPreset.contextWindow,
          paperWorkspaceId: currentDocument.workspaceId, paperItemKey: currentDocument.itemKey,
        });
        const effectiveSelectedChapters = params.selectedChapters ?? getReaderQaTabSnapshot(tabId)?.selectedChapters ?? [];
        const { chapterScope, lockedSection } = resolveLongDocTurnScopeAndPrefix({
          directiveResolution, selectedChapters: effectiveSelectedChapters, effectiveBlocks: blockReparse.effectiveBlocks,
        });

        const adaptiveBudgetEnabled = (qaRetrievalMode ?? settings.qaRetrievalMode) === 'adaptive' &&
          canUseOriginal(currentDocument) && activeQaPreset.supportsTools !== 'off' && qaRagEnabled && settings.localRagEnabled && settings.ragSourceMode !== 'off';
        const tokenBudget = computeQaTokenBudget({
          activeQaPreset, nextMessages, directiveContext: directiveResolution.injectedContext,
          question, l: lRef.current, activeSkillId: turnSkill?.id, selectedExcerpt,
          additionalInstructions: settings.qaAdditionalInstructions, adaptiveRetrievalEnabled: adaptiveBudgetEnabled,
          answerRenderMode: qaAnswerRenderMode,
          responseLanguage: settings.uiLanguage === 'en-US' ? 'English' : 'Simplified Chinese', scopeMode: effectiveScope,
        });
        const qaRequest = await awaitQaRequest(
          resolveQaRequest(question, {
            tokenBudget: tokenBudget === undefined || !adaptiveBudgetEnabled
              ? tokenBudget : Math.max(1, Math.floor(tokenBudget * 0.4)),
            signal: controller.signal, historyMessages: params.baseHistoryMessages,
            // 单章锁定前缀缓存时放开全书 RAG 召回跨章引用，再剔除已锁定章节重复片段。
            rangeFilter: lockedSection ? undefined : chapterScope.rangeFilter,
            lockedSection, chapterScopeLabels: chapterScope.chapterScopeLabels,
          }),
          controller.signal,
        );
        if (!isRequestCurrent()) {
          // 不能静默丢弃：仅对仍存活的标签页移除空占位并告知用户；已关标签页绝不复活僵尸分片。
          if (isTabAlive()) {
            removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
            if (!controller.signal.aborted) {
              setQaError(lRef.current('会话状态已切换，本次回答被丢弃，请重新发送问题。', 'The chat state changed, so this answer was discarded. Send the question again.'));
            }
          }
          return;
        }

        if (qaRequest.documentText === '__never__') {
          throw new Error(
            lRef.current(
              '请先加载 MinerU JSON，或先在 PDF / 结构块视图中选中文本。',
              'Load MinerU JSON first, or select text in the PDF or block view.',
            ),
          );
        }

        const citations = enrichCitationsWithRequestAttachmentSnapshot(
          qaRequest.citations,
          requestAttachmentSnapshot,
        );
        streamAssistantMessage = {
          ...nextAssistantMessage,
          qaContext: {
            ...qaRequest.qaContext,
            ...(selectedExcerpt?.text && !(Number.isSafeInteger(selectedExcerpt.pdfLocation?.pageNumber) && Number(selectedExcerpt.pdfLocation?.pageNumber) > 0) &&
              !(Number.isSafeInteger(selectedExcerpt.pageRange?.startPage) && Number(selectedExcerpt.pageRange?.startPage) > 0) &&
              !(selectedExcerpt.structuredBlocks?.length && selectedExcerpt.structuredBlocks.every((block) => Number.isSafeInteger(block.pageIndex) && block.pageIndex >= 0))
              ? { selectionWithoutPage: true } : {}),
          },
          citations,
        };
        readerQaStreamStore.start(currentSession.id, nextAssistantMessage.id, {
          qaContext: qaRequest.qaContext,
          citations,
          modelId: activeQaPreset.id,
          modelLabel: activeQaPreset.label,
          renderMode: qaAnswerRenderMode,
        });

        const updateStreamingAnswer = (answer: string) => {
          if (!isRequestCurrent()) return;
          if (thinkingStartedAt !== null && thinkingFinishedAt === null && answer.trim().length > 0) {
            thinkingFinishedAt = Date.now();
          }
          streamedAnswer = answer;
          // Transient per-tab slice: only the streaming bubble re-renders, qaSessions is untouched.
          readerQaStreamStore.update(currentSession.id, nextAssistantMessage.id, answer);
        };

        const updateStreamingThinking = (fullThinking: string) => {
          if (!isRequestCurrent()) return;
          if (thinkingStartedAt === null && fullThinking.length > 0) {
            thinkingStartedAt = Date.now();
          }
          streamedThinking = fullThinking;
          readerQaStreamStore.updateThinking(currentSession.id, nextAssistantMessage.id, fullThinking);
        };

        const adaptiveTracker = createQaAdaptiveStreamTracker({
          sessionId: currentSession.id,
          messageId: nextAssistantMessage.id,
          fallbackQaContext: qaRequest.qaContext,
          defaultMaxRounds: settings.qaMaxRounds,
          initialRetrievalMeta: extractRetrievalTraceMetadata(qaRequest.qaContext),
          requestAttachmentSnapshot,
          isRequestCurrent,
          getAssistantMessage: () => streamAssistantMessage,
          setAssistantMessage: (next) => { streamAssistantMessage = next; },
          resetStreamedAnswer: () => { streamedAnswer = ''; },
        });

        const { configured: embeddingConfigured, config: embedding } = buildQaEmbeddingConfig(settings, embeddingApiKey);
        const adaptiveEnabled = (qaRetrievalMode ?? settings.qaRetrievalMode ?? 'single') === 'adaptive' &&
          canUseOriginal(currentDocument) && activeQaPreset.supportsTools !== 'off' && qaRagEnabled && settings.localRagEnabled &&
          settings.ragSourceMode !== 'off' && qaRequest.qaContext.retrievalState === 'retrieved' && embeddingConfigured;

        const longDocMeta = resolveLongDocTurnMeta(outlineTreeSnapshot, state.pdfPageCountSnapshot?.count);
        const synthesisMapReduce = shouldEnableQaSynthesisMapReduce({
          skillId: turnSkill?.id, scopeMode: effectiveScope,
          documentTextLength: qaRequest.documentText?.length ?? 0,
          isLongDocument: longDocMeta.isLongDocument, pageCount: longDocMeta.pageCount,
        });
        const synthesisSources = synthesisMapReduce
          ? buildSynthesisSources({ citations, retrievals: qaRequest.retrievals, documentText: qaRequest.documentText })
          : undefined;

        const answer = await askDocumentOpenAICompatibleStream(
          {
            researchSkillId: turnSkill?.id, customResearchSkills, question, synthesisMapReduce,
            ...(synthesisSources ? { synthesisSources } : {}),
            ...(longDocMeta.isLongDocument ? { isLongDocument: true } : {}),
            ...(longDocMeta.pageCount ? { pageCount: longDocMeta.pageCount } : {}),
            ...(longDocMeta.docType ? { docType: longDocMeta.docType } : {}),
            ...(lockedSection ? { lockedSectionTitle: lockedSection.title, lockedSectionContent: lockedSection.prefixText } : {}),
            baseUrl: activeQaPreset.baseUrl, apiKey: activeQaPreset.apiKey.trim(), model: activeQaPreset.model,
            apiMode: activeQaPreset.apiMode, answerRenderMode: qaAnswerRenderMode,
            temperature: getModelRuntimeConfig(settings, 'qa').temperature,
            maxOutputTokens: activeQaPreset.maxOutputTokens, reasoningEffort: qaReasoningEffort,
            responseLanguage: settings.uiLanguage === 'en-US' ? 'English' : 'Simplified Chinese',
            additionalInstructions: settings.qaAdditionalInstructions || undefined,
            directiveContext: directiveResolution.injectedContext || undefined,
            qaScopeMode: qaRequest.qaContext.scopeMode,
            title: currentDocument.title, authors: currentDocument.creators || undefined, year: currentDocument.year || undefined,
            excerptText: selectedExcerpt?.text || undefined, documentText: qaRequest.documentText,
            blocks: qaRequest.blocks, messages: nextMessages.slice(-12),
            ...(adaptiveEnabled
              ? {
                  adaptiveRetrieval: buildAdaptiveRetrievalOptions({
                    maxRounds: settings.qaMaxRounds, scopeMode: qaRequest.qaContext.scopeMode ?? 'current',
                    currentDocumentKey: currentDocument.workspaceId, selectedPaperIds: qaScopePaperIds,
                    notePaperCandidates, embedding, seedCitations: citations,
                    supportsVision: Boolean(activeQaPreset.supportsVision), tokenBudget,
                    contextWindow: activeQaPreset.contextWindow,
                    isLongDocument: longDocMeta.isLongDocument, pageCount: longDocMeta.pageCount,
                    docType: longDocMeta.docType, structureConfidence: longDocMeta.structureConfidence,
                    outlinePreferred: longDocMeta.outlinePreferred,
                    selectedNodeIds: chapterScope.selectedNodeIds,
                    selectedSectionPathPrefix: chapterScope.selectedSectionPathPrefix,
                    lockedSectionTitle: lockedSection?.title,
                    lockedSectionContent: lockedSection?.prefixText,
                    rewrittenQuery: qaRequest.qaContext.rewrittenQuery,
                  }),
                }
              : {}),
          },
          {
            onDelta: (_delta, fullText) => updateStreamingAnswer(fullText),
            onThinkingDelta: (_delta, fullThinking) => updateStreamingThinking(fullThinking),
            ...adaptiveTracker,
          },
          controller.signal,
        );

        if (answer !== streamedAnswer) {
          updateStreamingAnswer(answer);
        }

        if (isRequestCurrent()) {
          // Commit the full answer exactly once; persistence/history never sees per-delta writes.
          commitStreamedAnswer(answer || streamedAnswer);
          setStatusMessage(formatQaSuccessStatus({
            qaContext: qaRequest.qaContext, directiveSummaryLabels: directiveResolution.summaryLabels, l: lRef.current,
          }));
        }
      } catch (nextError) {
        if (controller.signal.aborted) return;
        if (isRequestCurrent()) {
          if (streamedAnswer.trim()) commitStreamedAnswer(streamedAnswer);
          else removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
          setQaError(nextError instanceof Error ? nextError.message : lRef.current('文档问答失败', 'Document QA failed'));
        }
      } finally {
        readerQaStreamStore.finish(currentSession.id, nextAssistantMessage.id);
        const abortCleanup = resolveReaderQaStreamAbortCleanup({
          aborted: controller.signal.aborted, sameGeneration: qaHistoryGenerationRef.current === requestGeneration, streamedAnswer,
        });
        const updateExistingTab = useReaderQaStore.getState().updateExistingTabField;
        if (abortCleanup === 'commit-partial') {
          commitStreamedAnswer(streamedAnswer);
        } else if (abortCleanup === 'remove-placeholder' && isTabAlive()) {
          if (pendingSession.scopeType === 'global' || (pendingSession.workspaceId && pendingSession.workspaceId !== currentDocument.workspaceId)) {
            removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
          } else {
            updateExistingTab(tabId, 'qaSessions', (current) => removeFailedQaAssistantPlaceholder(current, currentSession.id, nextAssistantMessage.id));
          }
        }
        if (qaAbortControllersRef.current.get(currentSession.id) === controller) qaAbortControllersRef.current.delete(currentSession.id);
        if (qaHistoryGenerationRef.current === requestGeneration) {
          updateExistingTab(tabId, 'qaRunningSessionIds', (current) => current.filter((sessionId) => sessionId !== currentSession.id));
        }
      }
    },
    [
      activeQaPreset, activeQaSession, activeResearchSkillId, setActiveResearchSkillId, annotations, blockReparse.effectiveBlocks, currentDocument,
      embeddingApiKey, findSessionById, forceSaveCurrentPaperHistoryRef, lRef, loadCachedPdfDocumentText, localeRef,
      notePaperCandidates, notes, onOpenPreferences, pdfSource, persistSessionToSqlite,
      qaAbortControllersRef, qaAnswerRenderMode, qaConfigured, qaHistoryGenerationRef,
      qaHistoryReadyWorkspaceRef, qaRagEnabled, qaReasoningEffort, qaRetrievalMode,
      qaRunningSessionIds, qaScopeMode, qaScopePaperIds, removePlaceholderInLocalState,
      resolveQaRequest, selectedExcerpt, setQaAttachments, setQaDraftsBySessionId,
      setQaError, setQaInput, setQaRunningSessionIds, setRetrievalCitations,
      setRetrievalMaxRounds, setRetrievalRound, setRetrievalSteps, setRetrievalTrace,
      setSelectedQaSessionId, setStatusMessage, settings, state.pdfPageCountSnapshot?.count, tabId, upsertSessionInLocalState,
    ],
  );

  const handleSubmitQa = useCallback(async (inputOverride?: string, onAccepted?: () => void) => {
    const currentSession = activeQaSession ?? createQaSession(localeRef.current);
    await submitQaTurn({
      rawInput: inputOverride ?? qaInput, baseHistoryMessages: currentSession.messages,
      turnAttachments: qaAttachments, clearComposer: true,
      selectedChapters: getReaderQaTabSnapshot(tabId)?.selectedChapters ?? [], onAccepted,
    });
  }, [activeQaSession, localeRef, qaAttachments, qaInput, submitQaTurn, tabId]);

  const handleRegenerateQaMessage = useCallback((messageId: string) => {
    if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
    const targetIndex = activeQaSession.messages.findIndex((msg) => msg.id === messageId);
    if (targetIndex < 0) return;
    let userIndex = -1;
    for (let i = targetIndex - 1; i >= 0; i -= 1) {
      if (activeQaSession.messages[i].role === 'user') { userIndex = i; break; }
    }
    if (userIndex < 0) return;
    const userMessage = activeQaSession.messages[userIndex];
    void submitQaTurn({
      rawInput: userMessage.content,
      baseHistoryMessages: activeQaSession.messages.slice(0, userIndex),
      turnAttachments: userMessage.attachments ?? [],
      clearComposer: false,
    });
  }, [activeQaSession, qaRunningSessionIds, submitQaTurn]);

  const handleEditAndResendQaMessage = useCallback((messageId: string, nextContent: string) => {
    if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
    const trimmed = nextContent.trim();
    if (!trimmed) return;
    const targetIndex = activeQaSession.messages.findIndex((msg) => msg.id === messageId);
    if (targetIndex < 0) return;
    const userMessage = activeQaSession.messages[targetIndex];
    void submitQaTurn({
      rawInput: trimmed,
      baseHistoryMessages: activeQaSession.messages.slice(0, targetIndex),
      turnAttachments: userMessage.attachments ?? [],
      clearComposer: false,
    });
  }, [activeQaSession, qaRunningSessionIds, submitQaTurn]);

  const handleStopQa = useCallback(() => {
    if (selectedQaSessionId) qaAbortControllersRef.current.get(selectedQaSessionId)?.abort();
  }, [qaAbortControllersRef, selectedQaSessionId]);

  return { handleEditAndResendQaMessage, handleRegenerateQaMessage, handleStopQa, handleSubmitQa, resolveQaRequest };
}

export type QaStreamingApi = ReturnType<typeof useQaStreaming>;
