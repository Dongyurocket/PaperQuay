import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  consumePendingGlobalQaSession,
  emitJumpToNoteAnchor,
  OPEN_GLOBAL_QA_SESSION_EVENT,
  type OpenGlobalQaSessionEventDetail,
} from '../../../app/appEvents';
import {
  captureSystemScreenshot,
  readLocalBinaryFile,
  selectChatAttachmentPaths,
} from '../../../services/desktop';
import { extractTextFromMineruBlock } from '../../../services/mineru';
import {
  type NoteMutationOptions,
} from '../../../services/notes';
import { getPdfBlockCropDataUrl } from '../../pdf/pdfBlockCrop';
import { isValidBBox } from '../../../utils/bbox';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { resolveReaderNoteAnchorTarget } from '../documentReaderNotes';
import { noteDisplayTitle } from '../../notes/notesDisplay';
import { estimateRagTokens, trimDocumentTextToTokenBudget } from '../readerRag';
import {
  expandQuickTemplateCommand,
  formatQaSessionAsMarkdown,
  resolveQaDirectives,
} from '../readerQaCommands';
import { createPdfTextCache } from '../pdfTextCache';
import { askDocumentOpenAICompatibleStream } from '../../../services/qa';
import {
  deleteQaSession,
  ensureQaSessionsMigratedToSqlite,
  getQaSession,
  isQaSessionSqliteAvailable,
  listQaSessions,
  renameQaSession,
  searchQaSessions,
  subscribeQaSessionMutations,
  upsertQaSession,
} from '../../../services/qaSessions';
import { rewriteQaQueryIfNeeded } from '../../../services/qaQueryRewrite';
import {
  resolveLocalRag,
  resolveScopedLocalRag,
  type ScopedRagDocument,
} from '../../../services/localRag';
import { buildMineruMarkdownDocument, extractPdfTextByPdfJs } from '../../../services/summarySource';
import type {
  UpdateNoteRequest,
} from '../../../types/notes';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatSession,
  PositionedMineruBlock,
  QaSessionScopeType,
  QaSessionSearchHit,
  ReaderQaScopeMode,
  RagChunkContextSlice,
  QaRetrievalMode,
  QaRetrievalTrace,
} from '../../../types/reader';
import {
  loadPaperHistory,
} from '../../../utils/paperHistory';
import {
  buildAttachmentFromPath,
  buildQaSessionTitle,
  buildScreenshotAttachmentFromPath,
  createChatMessage,
  createQaSession,
  ReaderTabBridgeState,
  updateQaSession,
} from '../documentReaderShared';
import { appendUniqueChatAttachments } from '../documentReaderAttachments';
import {
  removeQaSession,
  removeFailedQaAssistantPlaceholder,
  resolveQaModelPreset,
  resolveQaSessionSelection,
  stripEmptyAssistantMessages,
} from '../documentReaderQaSessions';
import {
  createNativeLibraryWorkspaceItem,
  getModelRuntimeConfig,
} from '../readerShared';
import {
  buildScopedRagLibraryItems,
  describeScopedRagFailure,
  loadScopedRagDocuments,
} from '../readerQaScope';
import type { LocalRagResolution } from '../readerQaContext';
import { buildQaContext, formatQaContextStatus } from '../readerQaContext';
import { awaitQaRequest } from '../readerQaAbort';
import {
  getReaderQaTabSnapshot,
} from '../../../stores/useReaderQaStore';
import { isQaHistoryRestoreReady } from '../readerQaSessionLifecycle';
import {
  restorePaperQaHistory,
} from '../documentReaderHistory';
import {
  buildReaderAssistantSidebarProps,
  buildStreamedQaSession,
  readerQaStreamStore,
  resolveReaderQaStreamAbortCleanup,
} from '../readerAssistantSidebarProps';



import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';
import type { ReaderSummaryApi } from './useReaderSummary';
import type { ReaderNotesApi } from './useReaderNotes';
import type { ReaderAnnotationsApi } from './useReaderAnnotations';

const MAX_QA_IMAGE_BYTES = 8 * 1024 * 1024;

export function useReaderQa(state: ReaderTabState, documentApi: ReaderDocumentApi, summaryApi: ReaderSummaryApi, notesApi: ReaderNotesApi, annotationsApi: ReaderAnnotationsApi) {
  const { activeNoteId, activeQaPreset, activeQaSession, aiConfigured, annotations, assistantActivePanel, assistantDetached, bumpChatFocusSignal, capturingScreenshot, chatFocusSignal, currentDocument, document, embeddingApiKey, flatBlocks, forceSaveCurrentPaperHistoryRef, isActive, lRef, lastDocumentSignatureRef, libraryCategories, libraryStorageDir, loadLibraryPreviewBlocks, locale, localeRef, notePaperCandidates, notes, notesError, notesLoading, notesSaving, onBridgeStateChange, onNotePaperClick, onOpenPreferences, onQaActivePresetChange, pdfSource, pdfTextCacheRef, pendingNoteAnchorInsert, qaAbortControllersRef, qaAbortWorkspaceRef, qaAnswerRenderMode, qaAttachments, qaConfigured, qaDraftsBySessionId, qaError, qaExternalSession, qaExternalSessionRef, qaGlobalSessions, qaGlobalSessionsRef, qaHistoryExpectedRef, qaHistoryGenerationRef, qaHistoryReadyWorkspaceRef, qaInput, qaMessages, qaModelPresets, qaRagEnabled, qaReasoningEffort, qaRetrievalMode, qaRunningSessionIds, qaRunningSessionIdsRef, qaScopeDocumentsRef, qaScopeMode, qaScopePaperIds, qaScopeSessionIdRef, qaSessions, qaSessionsRef, ragBadgeByDocumentKey, readerLocaleText, readerNoteEditorSourceId, readerNoteExternalUpdate, retrievalCitations, retrievalMaxRounds, retrievalRound, retrievalSteps, retrievalTrace, screenshotBusy, selectedExcerpt, selectedQaPresetId, selectedQaPresetIdRef, selectedQaSessionId, selectedQaSessionIdRef, setAssistantActivePanel, setAssistantDetached, setCapturingScreenshot, setQaAnswerRenderMode, setQaAttachments, setQaDraftsBySessionId, setQaError, setQaExternalSession, setQaGlobalSessions, setQaInput, setQaRagEnabled, setQaReasoningEffort, setQaRetrievalMode, setQaRunningSessionIds, setQaScopeMode, setQaScopePaperIds, setQaSessions, setQaWorkspaceId, setRetrievalCitations, setRetrievalMaxRounds, setRetrievalRound, setRetrievalSteps, setRetrievalTrace, setSelectedQaPresetId, setSelectedQaSessionId, setStatusMessage, setWorkspaceStage, settings, statusMessage, tabId } = state;
  const { activateBlock, blockReparse, currentJsonName, currentPdfName, documentSource, handleCancelDocumentTranslation, handleClearTranslations, handleCloudParse, handleTranslateDocument, handleTranslateSelectedExcerpt, loadCachedPdfDocumentText, openDocumentItem, selectedExcerptError, selectedExcerptTranslating, selectedExcerptTranslation, summaryBlockInputs, translatedCount, translating } = documentApi;
  const { handleGeneratePaperSummary, loadMineruMarkdownForSummary } = summaryApi;
  const { handleAddSelectionToNote, handleAppendAssistantMessageToNote, handleCreateStandaloneNote, handleDeleteNote, handleJumpToNoteAnchor, handlePendingNoteAnchorInsertHandled, handleReaderNoteExternalUpdateApply, handleSaveAssistantMessageAsNote, handleSaveSessionAsNote, handleSelectNote, handleUpdateNote } = notesApi;
  const { handleAppendSelectedExcerptToQa, handleClearSelectedExcerpt } = annotationsApi;

  qaSessionsRef.current = qaSessions;
  qaGlobalSessionsRef.current = qaGlobalSessions;
  qaExternalSessionRef.current = qaExternalSession;
  qaRunningSessionIdsRef.current = qaRunningSessionIds;
  selectedQaSessionIdRef.current = selectedQaSessionId;
  selectedQaPresetIdRef.current = selectedQaPresetId;

  const findSessionById = useCallback(
    (sessionId: string): DocumentChatSession | null => {
      if (!sessionId) return null;
      const inPaper = qaSessionsRef.current.find((item) => item.id === sessionId);
      if (inPaper) return inPaper;
      const inGlobal = qaGlobalSessionsRef.current.find((item) => item.id === sessionId);
      if (inGlobal) return inGlobal;
      if (qaExternalSessionRef.current?.id === sessionId) {
        return qaExternalSessionRef.current;
      }
      return null;
    },
    [qaExternalSessionRef, qaGlobalSessionsRef, qaSessionsRef],
  );

  const persistSessionToSqlite = useCallback(
    (
      session: DocumentChatSession,
      options?: { pruneRemovedMessages?: boolean; silent?: boolean },
    ) => {
      if (!isQaSessionSqliteAvailable()) return;
      const [cleaned] = stripEmptyAssistantMessages([session]);
      if (!cleaned) return;
      const scopeType: QaSessionScopeType = cleaned.scopeType === 'global' ? 'global' : 'paper';
      const payload: DocumentChatSession = {
        ...cleaned,
        scopeType,
        workspaceId: scopeType === 'global' ? null : (cleaned.workspaceId || currentDocument.workspaceId),
        presetId: cleaned.presetId ?? (selectedQaPresetIdRef.current || null),
      };
      void upsertQaSession(payload, options).catch((persistError) => {
        console.warn('[qa-sessions] Failed to persist QA session to SQLite.', persistError);
      });
    },
    [currentDocument.workspaceId, selectedQaPresetIdRef],
  );

  const upsertSessionInLocalState = useCallback(
    (nextSession: DocumentChatSession) => {
      const scopeType: QaSessionScopeType = nextSession.scopeType === 'global' ? 'global' : 'paper';
      const normalized: DocumentChatSession = {
        ...nextSession,
        scopeType,
        workspaceId: scopeType === 'global' ? null : (nextSession.workspaceId || currentDocument.workspaceId),
        messageCount: nextSession.messages.length,
      };

      if (scopeType === 'global') {
        setQaSessions((current) => {
          const filtered = current.filter((item) => item.id !== normalized.id);
          if (filtered.length === current.length) return current;
          qaSessionsRef.current = filtered;
          return filtered;
        });
        setQaGlobalSessions((current) => {
          const updated = updateQaSession(current, normalized);
          qaGlobalSessionsRef.current = updated;
          return updated;
        });
        return normalized;
      }

      if (normalized.workspaceId && normalized.workspaceId !== currentDocument.workspaceId) {
        qaExternalSessionRef.current = normalized;
        setQaExternalSession(normalized);
        return normalized;
      }

      setQaGlobalSessions((current) => {
        const filtered = current.filter((item) => item.id !== normalized.id);
        if (filtered.length === current.length) return current;
        qaGlobalSessionsRef.current = filtered;
        return filtered;
      });
      setQaSessions((current) => {
        const updated = updateQaSession(current, normalized);
        qaSessionsRef.current = updated;
        return updated;
      });
      return normalized;
    },
    [
      currentDocument.workspaceId,
      qaExternalSessionRef,
      qaGlobalSessionsRef,
      qaSessionsRef,
      setQaExternalSession,
      setQaGlobalSessions,
      setQaSessions,
    ],
  );

  const removePlaceholderInLocalState = useCallback(
    (session: DocumentChatSession, assistantMessageId: string) => {
      const scopeType: QaSessionScopeType = session.scopeType === 'global' ? 'global' : 'paper';
      if (scopeType === 'global') {
        setQaGlobalSessions((current) => {
          const updated = removeFailedQaAssistantPlaceholder(current, session.id, assistantMessageId);
          qaGlobalSessionsRef.current = updated;
          return updated;
        });
        return;
      }
      if (session.workspaceId && session.workspaceId !== currentDocument.workspaceId) {
        setQaExternalSession((current) => {
          if (!current || current.id !== session.id) return current;
          const [updated] = removeFailedQaAssistantPlaceholder([current], session.id, assistantMessageId);
          qaExternalSessionRef.current = updated ?? current;
          return updated ?? current;
        });
        return;
      }
      setQaSessions((current) => {
        const updated = removeFailedQaAssistantPlaceholder(current, session.id, assistantMessageId);
        qaSessionsRef.current = updated;
        return updated;
      });
    },
    [
      currentDocument.workspaceId,
      qaExternalSessionRef,
      qaGlobalSessionsRef,
      qaSessionsRef,
      setQaExternalSession,
      setQaGlobalSessions,
      setQaSessions,
    ],
  );

  const resolvePaperTitleByWorkspaceId = useCallback(
    (workspaceId: string): string | null => {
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
    },
    [currentDocument.title, currentDocument.workspaceId, notePaperCandidates],
  );

  const effect_116 = useCallback(() => {
    qaScopeDocumentsRef.current.clear();
  }, [currentDocument.workspaceId, qaScopeDocumentsRef]);
  const effect_117 = useCallback(() => {
    if (!activeQaSession || qaScopeSessionIdRef.current === activeQaSession.id) return;
    qaScopeSessionIdRef.current = activeQaSession.id;
    setQaScopeMode(activeQaSession.ragScopeMode ?? 'current');
    setQaScopePaperIds(activeQaSession.ragScopePaperIds ?? []);
  }, [activeQaSession, qaScopeSessionIdRef, setQaScopeMode, setQaScopePaperIds]);
  const updateQaScope = useCallback((mode: ReaderQaScopeMode, paperIds: string[]) => {
      setQaScopeMode(mode);
      setQaScopePaperIds(paperIds);
      const sessionId = qaScopeSessionIdRef.current || selectedQaSessionIdRef.current;
      if (!sessionId) return;
      const existing = findSessionById(sessionId);
      if (!existing) return;

      // 在空白会话中将检索范围切到 selected / library 时，自动归属为全局跨文献会话；
      // 切回 current 时（若仍为空白）还原为当前文献会话。
      const isBlank = existing.messages.length === 0;
      const nextScopeType: QaSessionScopeType = isBlank
        ? (mode === 'selected' || mode === 'library' ? 'global' : 'paper')
        : (existing.scopeType === 'global' ? 'global' : 'paper');
      const nextWorkspaceId = nextScopeType === 'global'
        ? null
        : (existing.workspaceId || currentDocument.workspaceId);

      const updated: DocumentChatSession = {
        ...existing,
        scopeType: nextScopeType,
        workspaceId: nextWorkspaceId,
        ragScopeMode: mode,
        ragScopePaperIds: paperIds,
      };
      upsertSessionInLocalState(updated);

      // 已含消息的会话立即同步元数据到 SQLite（不删子消息）。
      if (!isBlank) {
        persistSessionToSqlite(updated, { pruneRemovedMessages: false });
      }
    }, [
      currentDocument.workspaceId,
      findSessionById,
      persistSessionToSqlite,
      qaScopeSessionIdRef,
      selectedQaSessionIdRef,
      setQaScopeMode,
      setQaScopePaperIds,
      upsertSessionInLocalState,
    ]);
  const qaScopePaperOptions = useMemo(
      () => notePaperCandidates
        .filter((paper) => paper.ragEnabled !== false)
        .map((paper) => ({
          id: paper.id,
          title: paper.title,
          titleZh: paper.titleZh ?? undefined,
          categoryIds: paper.categoryIds ?? [],
          ragBadge: ragBadgeByDocumentKey[paper.id] ?? ragBadgeByDocumentKey[`native-library:${paper.id}`],
        })),
      [notePaperCandidates, ragBadgeByDocumentKey],
    );
  const activeNoteTarget = useMemo(
      () => resolveReaderNoteAnchorTarget(notes, activeNoteId),
      [activeNoteId, notes],
    );
  const activeNoteTitle = activeNoteTarget
    ? noteDisplayTitle(activeNoteTarget.title, state.l)
    : null;
  const selectedQaSessionLoading = Boolean(
      activeQaSession && qaRunningSessionIds.includes(activeQaSession.id),
    );
  const resolveQaRequest = useCallback(async (
    question: string,
    options?: {
      tokenBudget?: number;
      signal?: AbortSignal;
      historyMessages?: DocumentChatMessage[];
    },
  ) => {
      const ragEnabledForQa =
        qaRagEnabled && settings.localRagEnabled && settings.ragSourceMode !== 'off';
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
      const retrievalSettings = effectiveRetrievalMode === 'adaptive'
        ? { ...settings, localRagTopK: adaptiveSeedTopK }
        : settings;
      const scopedQa = effectiveQaScopeMode !== 'current';
      let pdfDocumentText = '';
      let mineruDocumentText = '';

      if (settings.ragSourceMode === 'pdf-text' || settings.ragSourceMode === 'hybrid' || settings.qaSourceMode === 'pdf-text') {
        if (!pdfSource) {
          if (!scopedQa && settings.qaSourceMode === 'pdf-text') {
            throw new Error(
              lRef.current(
                '请先加载 PDF，或切换到 MinerU 内容问答。',
                'Load a PDF first, or switch back to MinerU-based QA.',
              ),
            );
          }
        } else {
          pdfDocumentText = await loadCachedPdfDocumentText().catch(() => '');

          if (!scopedQa && settings.qaSourceMode === 'pdf-text' && !pdfDocumentText.trim()) {
            throw new Error(
              lRef.current(
                '当前 PDF 未提取到可用文本，请改用 MinerU 内容问答，或确认 PDF 可被本地文本层读取。',
                'No usable text was extracted from the current PDF. Use MinerU-based QA instead, or confirm the local PDF text layer is readable.',
              ),
            );
          }
        }
      }

      if (settings.ragSourceMode === 'mineru-markdown' || settings.ragSourceMode === 'hybrid' || settings.qaSourceMode === 'mineru-markdown') {
        // 有手动编辑时必须以结构块重建，缓存 full.md 不包含编辑结果。
        mineruDocumentText = blockReparse.editCount > 0
          ? buildMineruMarkdownDocument(blockReparse.effectiveBlocks)
          : await loadMineruMarkdownForSummary().catch(() => '');
      }

      if (!mineruDocumentText.trim() && blockReparse.effectiveBlocks.length > 0) {
        // Markdown 缓存缺失时用结构块重建，避免已有 MinerU JSON 却无法参与 RAG。
        mineruDocumentText = buildMineruMarkdownDocument(blockReparse.effectiveBlocks);
      }

      if (!scopedQa && settings.qaSourceMode === 'mineru-markdown' && !mineruDocumentText.trim() && summaryBlockInputs.length === 0) {
        throw new Error(
          lRef.current(
            '请先加载 MinerU JSON，再进行基于 MinerU 内容的文档问答。',
            'Load a MinerU JSON file before starting MinerU-based document QA.',
          ),
        );
      }

      const embeddingConfigured = Boolean(
        embeddingApiKey.trim() &&
        settings.embeddingBaseUrl.trim() &&
        settings.embeddingModel.trim(),
      );
      const embedding = {
        baseUrl: settings.embeddingBaseUrl,
        apiKey: embeddingApiKey.trim(),
        model: settings.embeddingModel,
        dimensions: settings.embeddingDimensions,
        timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
      };

      // 决策 D3：多轮追问条件触发式 Query 改写（仅第 2 轮起且较短或含指代词；4s 超时失败静默回退）。
      let retrievalQuestion = question;
      let rewrittenQuery: string | undefined;
      if (
        effectiveRetrievalMode !== 'adaptive' &&
        ragEnabledForQa &&
        embeddingConfigured &&
        activeQaPreset &&
        options?.historyMessages?.length
      ) {
        const rewrite = await rewriteQaQueryIfNeeded({
          question,
          history: options.historyMessages.map((msg) => ({
            role: msg.role,
            content: msg.content,
          })),
          enabled: settings.qaQueryRewriteEnabled,
          llmOptions: {
            baseUrl: activeQaPreset.baseUrl,
            apiKey: activeQaPreset.apiKey.trim(),
            model: activeQaPreset.model,
            apiMode: activeQaPreset.apiMode,
            paperTitle: effectiveQaScopeMode === 'current' ? currentDocument?.title : undefined,
          },
          signal: options?.signal,
        });
        if (rewrite.rewritten && rewrite.query) {
          retrievalQuestion = rewrite.query;
          rewrittenQuery = rewrite.query;
        }
      }

      if (effectiveQaScopeMode !== 'current') {
        if (effectiveQaScopeMode === 'selected' && qaScopePaperIds.length === 0) {
          throw new Error(lRef.current(
            '请至少选择一篇文献，或切回当前文献范围。',
            'Select at least one paper, or switch back to the current paper scope.',
          ));
        }

        if (!embeddingConfigured) {
          throw new Error(lRef.current(
            '选定文献 / 全库问答需要配置 Embedding 模型；请先在设置中完成配置，或切回当前文献。',
            'Selected-paper and whole-library QA require an embedding configuration. Configure it in Settings, or switch back to the current paper.',
          ));
        }

        const currentScopedDocument: ScopedRagDocument | undefined = currentDocument
          ? {
              item: currentDocument,
              mineruBlocks: blockReparse.effectiveBlocks,
              mineruDocumentText,
              pdfDocumentText,
            }
          : undefined;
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
                readLocalBinaryFile,
                extractPdfTextByPdfJs,
                buildMineruMarkdownDocument,
              },
            })
          : { documents: [], missing: [] };
        const libraryItems = effectiveQaScopeMode === 'library'
          ? buildScopedRagLibraryItems(
              notePaperCandidates,
              (paper) => createNativeLibraryWorkspaceItem(paper, libraryStorageDir),
            )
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
        });
        const skippedDocuments = [...missing, ...scoped.skippedDocuments];

        if (scoped.resolution.kind === 'retrieved') {
          return {
            blocks: summaryBlockInputs,
            documentText: scoped.resolution.documentText,
            qaContext: buildQaContext({
              origin: 'local-rag',
              rag: scoped.resolution,
              skippedPaperTitles: skippedDocuments.map((entry) => entry.title),
              scopeMode: effectiveQaScopeMode,
              rewrittenQuery,
            }),
            citations: scoped.resolution.citations,
          };
        }

        // 多文献范围没有“当前文献全文”可退；明确失败原因，避免拿当前文献冒充范围答案。
        throw new Error(describeScopedRagFailure(
          { ...scoped, skippedDocuments },
          lRef.current,
        ));
      }

      const skippedPaperTitles: string[] = [];
      let ragResolution: LocalRagResolution =
        ragEnabledForQa
          ? {
              kind: 'missing-embedding-config' as const,
            }
          : {
              kind: 'disabled' as const,
            };

      if (currentDocument?.ragEnabled === false) {
        ragResolution = { kind: 'excluded' };
      } else if (ragEnabledForQa && currentDocument && embeddingConfigured) {
        ragResolution = await resolveLocalRag({
          item: currentDocument,
          settings: retrievalSettings,
          embedding,
          question: retrievalQuestion,
          excerptText: selectedExcerpt?.text,
          mineruBlocks: blockReparse.effectiveBlocks,
          mineruDocumentText,
          pdfDocumentText,
          tokenBudget: options?.tokenBudget,
          signal: options?.signal,
        });

        if (ragResolution.kind === 'retrieved') {
          return {
            blocks: summaryBlockInputs,
            documentText: ragResolution.documentText,
            qaContext: buildQaContext({
              origin: 'local-rag',
              rag: ragResolution,
              skippedPaperTitles,
              scopeMode: 'current',
              rewrittenQuery,
            }),
            citations: ragResolution.citations,
          };
        }
      }

      const pdfText = trimDocumentTextToTokenBudget(pdfDocumentText, options?.tokenBudget);

      if (settings.qaSourceMode === 'pdf-text') {
        return {
          blocks: summaryBlockInputs,
          documentText: pdfText.text,
          qaContext: {
            ...buildQaContext({
              origin: 'pdf-text',
              rag: ragResolution,
              scopeMode: 'current',
            }),
            ...(pdfText.truncated ? { budgetSkippedCount: 1 } : {}),
          },
          citations: [],
        };
      }

      const mineruText = trimDocumentTextToTokenBudget(
        mineruDocumentText,
        options?.tokenBudget,
      );

      return {
        blocks: summaryBlockInputs,
        documentText: mineruText.text,
        qaContext: {
          ...buildQaContext({
            origin: 'mineru-markdown',
            rag: ragResolution,
            scopeMode: 'current',
          }),
          ...(mineruText.truncated ? { budgetSkippedCount: 1 } : {}),
        },
        citations: [],
      };
    }, [
      activeQaPreset,
      loadMineruMarkdownForSummary,
      loadCachedPdfDocumentText,
      currentDocument,
      embeddingApiKey,
      blockReparse.editCount,
      blockReparse.effectiveBlocks,
      lRef,
      libraryStorageDir,
      loadLibraryPreviewBlocks,
      notePaperCandidates,
      pdfSource,
      qaRagEnabled,
      qaScopeDocumentsRef,
      qaScopeMode,
      qaScopePaperIds,
      selectedExcerpt?.text,
      qaRetrievalMode,
      settings,
      settings.qaSourceMode,
      summaryBlockInputs,
    ]);
  const handleOpenFloatingAssistant = useCallback(() => {
      setAssistantDetached(true);
      if (assistantActivePanel === 'chat') {
        setAssistantActivePanel(null);
      }
      setWorkspaceStage('reading');
      setStatusMessage(
        lRef.current('文档问答已切换为独立浮动窗口', 'Moved document chat to a detached floating window'),
      );
    }, [assistantActivePanel, lRef, setAssistantActivePanel, setAssistantDetached, setStatusMessage, setWorkspaceStage]);
  const handleAttachAssistant = useCallback(() => {
      setAssistantDetached(false);
      setAssistantActivePanel('chat');
      setStatusMessage(lRef.current('文档问答已停靠回右侧面板', 'Docked document chat back to the right sidebar'));
    }, [lRef, setAssistantActivePanel, setAssistantDetached, setStatusMessage]);
  const handleCreateQaSession = useCallback(
      (scopeOverride?: QaSessionScopeType) => {
        const targetScopeType: QaSessionScopeType =
          scopeOverride ?? (qaScopeMode === 'selected' || qaScopeMode === 'library' ? 'global' : 'paper');
        const targetRagScopeMode: ReaderQaScopeMode =
          targetScopeType === 'global'
            ? (qaScopeMode === 'current' ? 'library' : qaScopeMode)
            : 'current';
        const targetPaperIds = targetRagScopeMode === 'selected' ? qaScopePaperIds : [];
        const nextSession = createQaSession(localeRef.current, {
          scopeType: targetScopeType,
          workspaceId: targetScopeType === 'global' ? null : currentDocument.workspaceId,
          presetId: selectedQaPresetIdRef.current || null,
          ragScopeMode: targetRagScopeMode,
          ragScopePaperIds: targetPaperIds,
        });

        if (selectedQaSessionId) {
          setQaDraftsBySessionId((drafts) => ({ ...drafts, [selectedQaSessionId]: qaInput }));
        }
        upsertSessionInLocalState(nextSession);
        qaScopeSessionIdRef.current = nextSession.id;
        setQaScopeMode(targetRagScopeMode);
        setQaScopePaperIds(targetPaperIds);
        setSelectedQaSessionId(nextSession.id);
        setQaInput('');
        setQaAttachments([]);
        setQaError('');
        setStatusMessage(
          targetScopeType === 'global'
            ? lRef.current('已创建跨文献全局会话', 'Created a new cross-paper global chat')
            : lRef.current('已创建新会话', 'Created a new chat session'),
        );
      },
      [
        currentDocument.workspaceId,
        lRef,
        localeRef,
        qaInput,
        qaScopeMode,
        qaScopePaperIds,
        qaScopeSessionIdRef,
        selectedQaPresetIdRef,
        selectedQaSessionId,
        setQaAttachments,
        setQaDraftsBySessionId,
        setQaError,
        setQaInput,
        setQaScopeMode,
        setQaScopePaperIds,
        setSelectedQaSessionId,
        setStatusMessage,
        upsertSessionInLocalState,
      ],
    );
  const handleSelectQaSession = useCallback(
      (sessionId: string, sessionHint?: DocumentChatSession) => {
        if (!sessionId || sessionId === selectedQaSessionId) {
          return;
        }

        const localSession =
          resolveQaSessionSelection(qaSessions, sessionId) ??
          resolveQaSessionSelection(qaGlobalSessions, sessionId) ??
          (qaExternalSession?.id === sessionId ? qaExternalSession : null) ??
          sessionHint ??
          null;

        const applySelectedSession = (resolved: DocumentChatSession) => {
          if (selectedQaSessionId) {
            setQaDraftsBySessionId((drafts) => ({ ...drafts, [selectedQaSessionId]: qaInput }));
          }
          if (resolved.scopeType === 'global') {
            setQaGlobalSessions((current) => {
              const updated = updateQaSession(current, resolved);
              qaGlobalSessionsRef.current = updated;
              return updated;
            });
          } else if (resolved.workspaceId && resolved.workspaceId !== currentDocument.workspaceId) {
            qaExternalSessionRef.current = resolved;
            setQaExternalSession(resolved);
          } else {
            setQaSessions((current) => {
              const updated = updateQaSession(current, resolved);
              qaSessionsRef.current = updated;
              return updated;
            });
          }
          setSelectedQaSessionId(resolved.id);
          setQaInput(qaDraftsBySessionId[resolved.id] ?? '');
          setQaAttachments([]);
          setQaError('');
          setStatusMessage(
            lRef.current(`已切换到会话：${resolved.title}`, `Switched to session: ${resolved.title}`),
          );
        };

        const needsHydrate =
          !localSession ||
          (localSession.messages.length === 0 && (localSession.messageCount ?? 0) > 0);

        if (localSession && !needsHydrate) {
          applySelectedSession(localSession);
          return;
        }

        if (localSession) {
          // 先切换选中态，避免点击卡顿；随后从 SQLite 拉取完整消息回填。
          applySelectedSession(localSession);
        }

        if (!isQaSessionSqliteAvailable()) return;
        void getQaSession(sessionId)
          .then((hydrated) => {
            if (!hydrated) return;
            upsertSessionInLocalState(hydrated);
            if (!localSession) {
              applySelectedSession(hydrated);
            }
          })
          .catch((error) => {
            console.warn('[qa-sessions] Failed to load full QA session from SQLite.', error);
          });
      },
      [
        currentDocument.workspaceId,
        lRef,
        qaDraftsBySessionId,
        qaExternalSession,
        qaExternalSessionRef,
        qaGlobalSessions,
        qaGlobalSessionsRef,
        qaInput,
        qaSessions,
        qaSessionsRef,
        selectedQaSessionId,
        setQaAttachments,
        setQaDraftsBySessionId,
        setQaError,
        setQaExternalSession,
        setQaGlobalSessions,
        setQaInput,
        setQaSessions,
        setSelectedQaSessionId,
        setStatusMessage,
        upsertSessionInLocalState,
      ],
    );
  const handleRenameQaSession = useCallback(
      (sessionId: string, nextTitle: string) => {
        const trimmed = nextTitle.trim().slice(0, 80);
        if (!trimmed) return;
        const existing = findSessionById(sessionId);
        const now = Date.now();
        if (existing) {
          const updated: DocumentChatSession = { ...existing, title: trimmed, updatedAt: now };
          upsertSessionInLocalState(updated);
          if (isQaSessionSqliteAvailable()) {
            void renameQaSession(sessionId, trimmed)
              .then((renamed) => {
                // 若该会话此前为空白未落盘状态，改用 UPSERT 写入 SQLite。
                if (!renamed) {
                  persistSessionToSqlite(updated, { pruneRemovedMessages: false });
                }
              })
              .catch((error) => {
                console.warn('[qa-sessions] Failed to rename QA session in SQLite.', error);
              });
          }
        } else if (isQaSessionSqliteAvailable()) {
          void renameQaSession(sessionId, trimmed).catch(() => undefined);
        }
        setStatusMessage(lRef.current(`已重命名会话：${trimmed}`, `Renamed chat: ${trimmed}`));
      },
      [findSessionById, lRef, persistSessionToSqlite, setStatusMessage, upsertSessionInLocalState],
    );
  const handleExportQaSessionMarkdown = useCallback(
      async (sessionId?: string) => {
        let target = (sessionId ? findSessionById(sessionId) : null) ?? activeQaSession;
        if (
          target &&
          target.messages.length === 0 &&
          (target.messageCount ?? 0) > 0 &&
          isQaSessionSqliteAvailable()
        ) {
          target = (await getQaSession(target.id).catch(() => null)) ?? target;
        }
        if (!target || target.messages.length === 0) {
          setStatusMessage(lRef.current('当前对话还没有可导出的消息', 'This chat has no messages to export'));
          return;
        }
        const titleContext =
          target.scopeType === 'global'
            ? lRef.current('跨文献全局会话', 'Cross-Paper Global Chat')
            : (target.workspaceId ? resolvePaperTitleByWorkspaceId(target.workspaceId) : null) || currentDocument.title;
        const markdown = formatQaSessionAsMarkdown(target, titleContext, locale);
        const copied = await copyTextToClipboard(markdown, { preserveWhitespace: true });
        setStatusMessage(
          copied
            ? lRef.current('已将整段对话导出并复制为 Markdown', 'Copied full chat transcript as Markdown')
            : lRef.current('导出 Markdown 失败，请重试', 'Failed to copy Markdown transcript'),
        );
      },
      [activeQaSession, currentDocument.title, findSessionById, lRef, locale, resolvePaperTitleByWorkspaceId, setStatusMessage],
    );
  const handleDeleteQaSession = useCallback(
      (sessionId: string) => {
        if (qaRunningSessionIds.includes(sessionId)) {
          setStatusMessage(lRef.current('当前会话正在回复，完成后再删除。', 'This chat is replying. Delete it after the reply finishes.'));
          return;
        }

        const target = findSessionById(sessionId);
        const targetScopeType: QaSessionScopeType = target?.scopeType === 'global' ? 'global' : 'paper';
        const targetWorkspaceId = targetScopeType === 'global' ? null : (target?.workspaceId ?? currentDocument.workspaceId);

        setQaDraftsBySessionId((drafts) => {
          if (!(sessionId in drafts)) return drafts;
          const next = { ...drafts };
          delete next[sessionId];
          return next;
        });

        let fallbackSelectedId = '';

        if (targetScopeType === 'global') {
          const nextGlobal = qaGlobalSessions.filter((item) => item.id !== sessionId);
          qaGlobalSessionsRef.current = nextGlobal;
          setQaGlobalSessions(nextGlobal);
          fallbackSelectedId = nextGlobal[0]?.id ?? qaSessions[0]?.id ?? '';
        } else if (qaExternalSession?.id === sessionId) {
          qaExternalSessionRef.current = null;
          setQaExternalSession(null);
          fallbackSelectedId = qaSessions[0]?.id ?? qaGlobalSessions[0]?.id ?? '';
        } else if (qaSessions.some((item) => item.id === sessionId)) {
          const nextSelection = removeQaSession(
            qaSessions,
            sessionId,
            () => createQaSession(localeRef.current, {
              scopeType: 'paper',
              workspaceId: currentDocument.workspaceId,
            }),
          );
          qaSessionsRef.current = nextSelection.sessions;
          setQaSessions(nextSelection.sessions);
          fallbackSelectedId = nextSelection.selectedSessionId;
        } else {
          // 从搜索结果直接删除其他文献会话
          fallbackSelectedId = selectedQaSessionId;
        }

        if (selectedQaSessionId === sessionId) {
          if (!fallbackSelectedId) {
            const fresh = createQaSession(localeRef.current, {
              scopeType: 'paper',
              workspaceId: currentDocument.workspaceId,
            });
            qaSessionsRef.current = [fresh];
            setQaSessions([fresh]);
            fallbackSelectedId = fresh.id;
          }
          setSelectedQaSessionId(fallbackSelectedId);
          setQaInput(qaDraftsBySessionId[fallbackSelectedId] ?? '');
          setQaAttachments([]);
          setQaError('');
        }

        if (isQaSessionSqliteAvailable()) {
          void deleteQaSession(sessionId, {
            scopeType: targetScopeType,
            workspaceId: targetWorkspaceId,
          }).catch((error) => {
            console.warn('[qa-sessions] Failed to delete QA session in SQLite.', error);
          });
        }
        setStatusMessage(lRef.current('已删除会话', 'Deleted the chat session'));
      },
      [
        currentDocument.workspaceId,
        findSessionById,
        lRef,
        localeRef,
        qaDraftsBySessionId,
        qaExternalSession?.id,
        qaExternalSessionRef,
        qaGlobalSessions,
        qaGlobalSessionsRef,
        qaRunningSessionIds,
        qaSessions,
        qaSessionsRef,
        selectedQaSessionId,
        setQaAttachments,
        setQaDraftsBySessionId,
        setQaError,
        setQaExternalSession,
        setQaGlobalSessions,
        setQaInput,
        setQaSessions,
        setSelectedQaSessionId,
        setStatusMessage,
      ],
    );
  const handleSearchQaSessions = useCallback(
      async (
        query: string,
        scope: 'paper' | 'global' | 'all',
      ): Promise<QaSessionSearchHit[]> => {
        const trimmed = query.trim();
        if (isQaSessionSqliteAvailable()) {
          return searchQaSessions({
            query: trimmed,
            scopeType: scope,
            workspaceId: scope === 'paper' ? currentDocument.workspaceId : null,
            limit: 50,
          });
        }

        // 无 Electron bridge 时的纯前端兜底过滤
        const lower = trimmed.toLowerCase();
        const pool =
          scope === 'paper'
            ? qaSessionsRef.current
            : scope === 'global'
              ? qaGlobalSessionsRef.current
              : [...qaSessionsRef.current, ...qaGlobalSessionsRef.current];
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
      },
      [currentDocument.workspaceId, qaGlobalSessionsRef, qaSessionsRef],
    );
  const handleRefreshQaSessions = useCallback(() => {
      if (!isQaSessionSqliteAvailable() || !currentDocument.workspaceId) return;
      const workspaceId = currentDocument.workspaceId;
      void Promise.all([
        listQaSessions({ scopeType: 'paper', workspaceId, includeMessages: true }),
        listQaSessions({ scopeType: 'global', includeMessages: true }),
      ])
        .then(([paperRows, globalRows]) => {
          if (qaHistoryReadyWorkspaceRef.current !== workspaceId) return;
          const runningSet = new Set(qaRunningSessionIdsRef.current);
          setQaSessions((current) => {
            const byId = new Map(paperRows.map((item) => [item.id, item]));
            // 保留正在流式运行中或尚未发送消息的本地空白会话不被冲掉。
            for (const local of current) {
              if (runningSet.has(local.id) || (local.messages.length === 0 && !byId.has(local.id))) {
                byId.set(local.id, local);
              }
            }
            const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
            const next = merged.length > 0 ? merged : current;
            qaSessionsRef.current = next;
            return next;
          });
          setQaGlobalSessions((current) => {
            const byId = new Map(globalRows.map((item) => [item.id, item]));
            for (const local of current) {
              if (runningSet.has(local.id) || (local.messages.length === 0 && !byId.has(local.id))) {
                byId.set(local.id, local);
              }
            }
            const next = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
            qaGlobalSessionsRef.current = next;
            return next;
          });
        })
        .catch(() => undefined);
    }, [
      currentDocument.workspaceId,
      qaGlobalSessionsRef,
      qaHistoryReadyWorkspaceRef,
      qaRunningSessionIdsRef,
      qaSessionsRef,
      setQaGlobalSessions,
      setQaSessions,
    ]);
  const handleQaPresetChange = useCallback(
      (presetId: string) => {
        const nextPreset = resolveQaModelPreset(qaModelPresets, presetId);

        if (!nextPreset) {
          return;
        }

        setSelectedQaPresetId(nextPreset.id);
        onQaActivePresetChange(nextPreset.id);
        setStatusMessage(
          lRef.current(`已切换问答模型：${nextPreset.label}`, `Switched QA model: ${nextPreset.label}`),
        );
      },
      [lRef, onQaActivePresetChange, qaModelPresets, setSelectedQaPresetId, setStatusMessage],
    );
  const handleRemoveAttachment = useCallback((attachmentId: string) => {
      setQaAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
    }, [setQaAttachments]);
  const [ragContextCitation, setRagContextCitation] = useState<DocumentChatCitation | null>(null);
  const effect_236 = useCallback(() => {
    void currentDocument.workspaceId;
    setRagContextCitation(null);
  }, [currentDocument.workspaceId]);
  const handlePreviewQaCitationContext = useCallback(
      (citation: DocumentChatCitation) => {
        setWorkspaceStage('reading');
        setAssistantActivePanel('chat');
        setRagContextCitation(citation);
      },
      [setAssistantActivePanel, setWorkspaceStage],
    );
  const handleLocateRagContextSlice = useCallback(
      (slice: RagChunkContextSlice) => {
        const samePageBlocks =
          slice.pageIndex !== null
            ? flatBlocks.filter((block) => block.pageIndex === slice.pageIndex)
            : [];
        const targetBlock =
          (slice.blockId ? flatBlocks.find((block) => block.blockId === slice.blockId) : null) ??
          samePageBlocks.find((block) => block.type !== 'title') ??
          samePageBlocks[0] ??
          null;

        if (!targetBlock) {
          setStatusMessage(
            lRef.current(
              '未找到上下文切片对应的结构块',
              'Could not find the block for the context chunk',
            ),
          );
          return;
        }

        setRagContextCitation(null);
        setWorkspaceStage('reading');
        activateBlock(
          targetBlock,
          lRef.current(
            `已定位到上下文切片 · ${targetBlock.blockId}`,
            `Focused context chunk · ${targetBlock.blockId}`,
          ),
        );
      },
      [activateBlock, currentDocument.itemKey, flatBlocks, lRef, setStatusMessage, setWorkspaceStage],
    );
  const handleOpenCitationInNewTab = useCallback(
      (citation: DocumentChatCitation) => {
        const targetPaperId = citation.paperId?.trim();
        if (!targetPaperId) return;
        const pageLabel =
          citation.pageIndex !== null && citation.pageIndex !== undefined
            ? `P${citation.pageIndex + 1}`
            : citation.label;
        emitJumpToNoteAnchor({
          requestId: `qa-cite-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
          jumpSource: 'agent-rag',
          targetPaperId,
          noteId: `qa-citation:${citation.id}`,
          noteTitle: citation.paperTitle || targetPaperId,
          notePaperId: targetPaperId,
          anchorId: citation.id,
          anchorPaperId: targetPaperId,
          anchorLabel: `[S${citation.label}] ${pageLabel}`,
          blockId: citation.blockId ?? null,
          pageIndex: citation.pageIndex ?? null,
          previewText: citation.previewText ?? null,
          sourceType: citation.sourceType,
        });
        setStatusMessage(
          lRef.current(
            `正在新标签页打开《${citation.paperTitle ?? targetPaperId}》并跳转到 ${pageLabel}`,
            `Opening "${citation.paperTitle ?? targetPaperId}" in a new tab at ${pageLabel}`,
          ),
        );
      },
      [lRef, setStatusMessage],
    );
  const handleSelectQaCitation = useCallback(
      (citation: DocumentChatCitation) => {
        if (citation.paperId && citation.paperId !== currentDocument.itemKey) {
          handleOpenCitationInNewTab(citation);
          return;
        }
        const samePageBlocks =
          citation.pageIndex !== null && citation.pageIndex !== undefined
            ? flatBlocks.filter((block) => block.pageIndex === citation.pageIndex)
            : [];
        const samePageBodyBlock =
          samePageBlocks.find((block) => block.type !== 'title') ?? samePageBlocks[0] ?? null;
        const targetBlock =
          (citation.blockId
            ? flatBlocks.find((block) => block.blockId === citation.blockId)
            : null) ??
          samePageBodyBlock;

        if (!targetBlock) {
          setStatusMessage(
            lRef.current(
              `未找到引用 ${citation.label} 对应的结构块`,
              `Could not find the block for citation ${citation.label}`,
            ),
          );
          return;
        }

        setWorkspaceStage('reading');
        if (!assistantDetached) {
          setAssistantActivePanel('chat');
        }
        activateBlock(
          targetBlock,
          lRef.current(
            `已定位到引用 [S${citation.label}] · ${targetBlock.blockId}`,
            `Focused citation [S${citation.label}] · ${targetBlock.blockId}`,
          ),
        );
      },
      [
        activateBlock,
        assistantDetached,
        currentDocument.itemKey,
        flatBlocks,
        handleOpenCitationInNewTab,
        lRef,
        setAssistantActivePanel,
        setStatusMessage,
        setWorkspaceStage,
      ],
    );
  const handleAddQaAttachments = useCallback(
      (incoming: DocumentChatAttachment[]) => {
        if (incoming.length === 0) return;
        const accepted: DocumentChatAttachment[] = [];
        const rejectedReasons: string[] = [];

        for (const item of incoming) {
          const isImage = item.kind === 'image' || item.kind === 'screenshot';
          if (isImage) {
            if (activeQaPreset && activeQaPreset.supportsVision !== true) {
              rejectedReasons.push(
                lRef.current(
                  `当前模型「${activeQaPreset.label}」未启用视觉能力，无法附加图片（请在设置中开启该预设的视觉支持或切换多模态模型）。`,
                  `Model "${activeQaPreset.label}" does not have vision enabled. Enable vision in Settings or switch to a multimodal preset.`,
                ),
              );
              continue;
            }
            if (item.size > MAX_QA_IMAGE_BYTES) {
              rejectedReasons.push(
                lRef.current(
                  `图片「${item.name}」超过 8 MB 上限，已跳过。`,
                  `Image "${item.name}" exceeds the 8 MB limit and was skipped.`,
                ),
              );
              continue;
            }
          }
          accepted.push(item);
        }

        if (accepted.length > 0) {
          setQaAttachments((current) => appendUniqueChatAttachments(current, accepted));
          setStatusMessage(
            lRef.current(`已添加 ${accepted.length} 个附件`, `Added ${accepted.length} attachment(s)`),
          );
        }
        if (rejectedReasons.length > 0) {
          setQaError(rejectedReasons[0]);
        } else {
          setQaError('');
        }
      },
      [activeQaPreset, lRef, setQaAttachments, setQaError, setStatusMessage],
    );
  const handleSelectQaAttachments = useCallback(
      async (kind: 'image' | 'file') => {
        if (kind === 'image' && activeQaPreset && activeQaPreset.supportsVision !== true) {
          setQaError(
            lRef.current(
              `当前模型「${activeQaPreset.label}」未启用视觉能力，请在设置中勾选该预设的视觉支持或切换视觉模型。`,
              `Model "${activeQaPreset.label}" does not have vision enabled. Enable vision in Settings or switch to a vision model.`,
            ),
          );
          return;
        }
        try {
          const paths = await selectChatAttachmentPaths(kind);

          if (paths.length === 0) {
            setStatusMessage(
              kind === 'image'
                ? lRef.current('已取消选择图片附件', 'Cancelled image attachment selection')
                : lRef.current('已取消选择文件附件', 'Cancelled file attachment selection'),
            );
            return;
          }

          const attachments = await Promise.all(
            paths.map((path) => buildAttachmentFromPath(path, kind, localeRef.current)),
          );

          handleAddQaAttachments(attachments);
        } catch (nextError) {
          setQaError(
            nextError instanceof Error ? nextError.message : lRef.current('加载问答附件失败', 'Failed to load chat attachments'),
          );
        }
      },
      [activeQaPreset, handleAddQaAttachments, lRef, localeRef, setQaError, setStatusMessage],
    );
  const handleAskAiAboutBlock = useCallback(
      async (block: PositionedMineruBlock) => {
        const blockTypeLabelZh =
          block.type === 'image'
            ? '图'
            : block.type === 'table'
              ? '表'
              : block.type === 'equation'
                ? '公式'
                : '区块';
        const blockTypeLabelEn =
          block.type === 'image'
            ? 'figure'
            : block.type === 'table'
              ? 'table'
              : block.type === 'equation'
                ? 'formula'
                : 'block';
        const blockText = extractTextFromMineruBlock(block).trim();
        const pageNum = block.pageIndex + 1;
        let attachedImage = false;

        if (pdfSource && isValidBBox(block.bbox) && activeQaPreset?.supportsVision === true) {
          try {
            const cropDataUrl = await getPdfBlockCropDataUrl(pdfSource, block, { mode: 'ai' });
            if (cropDataUrl) {
              const base64Part = cropDataUrl.split(',')[1] ?? '';
              const byteSize = Math.ceil((base64Part.length * 3) / 4);
              const cropAttachment: DocumentChatAttachment = {
                id: `block-crop-${block.blockId}-${Date.now()}`,
                kind: 'image',
                name: `${block.type}-p${pageNum}.png`,
                mimeType: 'image/png',
                size: byteSize,
                dataUrl: cropDataUrl,
              };
              handleAddQaAttachments([cropAttachment]);
              attachedImage = byteSize <= MAX_QA_IMAGE_BYTES;
            }
          } catch {
            // Fall back smoothly to text-only prompt if PDF crop fails.
          }
        }

        const header = lRef.current(
          `请结合第 ${pageNum} 页的这个${blockTypeLabelZh}（${block.blockId}）回答我的问题：`,
          `Please explain this ${blockTypeLabelEn} on Page ${pageNum} (${block.blockId}):`,
        );
        const promptBody = blockText
          ? `${header}\n"""\n${blockText.slice(0, 2000)}\n"""\n`
          : `${header}\n`;

        setQaInput((current) => (current.trim() ? `${current}\n\n${promptBody}` : promptBody));
        if (!assistantDetached) {
          setAssistantActivePanel('chat');
        }
        setWorkspaceStage('reading');
        bumpChatFocusSignal();
        setStatusMessage(
          attachedImage
            ? lRef.current(
                `已将该${blockTypeLabelZh}高清切片与文本加入问答`,
                `Attached ${blockTypeLabelEn} image crop and text to chat`,
              )
            : activeQaPreset && activeQaPreset.supportsVision !== true && isValidBBox(block.bbox)
              ? lRef.current(
                  `已将该${blockTypeLabelZh}文本加入问答（当前模型未开启视觉能力，未附加切片图）`,
                  `Added ${blockTypeLabelEn} text to chat (image crop skipped because vision is disabled on this model)`,
                )
              : lRef.current(
                  `已将该${blockTypeLabelZh}内容加入问答`,
                  `Added ${blockTypeLabelEn} content to chat`,
                ),
        );
      },
      [
        activeQaPreset,
        assistantDetached,
        bumpChatFocusSignal,
        handleAddQaAttachments,
        lRef,
        pdfSource,
        setAssistantActivePanel,
        setQaInput,
        setStatusMessage,
        setWorkspaceStage,
      ],
    );
  const handleCaptureSystemScreenshotNative = useCallback(async () => {
      if (capturingScreenshot) {
        return;
      }

      try {
        setCapturingScreenshot(true);
        setQaError('');
        setStatusMessage(lRef.current('正在启动系统截图...', 'Starting system screenshot...'));

        const screenshot = await captureSystemScreenshot();

        if (!screenshot) {
          setStatusMessage(lRef.current('已取消系统截图', 'System screenshot cancelled'));
          return;
        }

        const attachment = await buildScreenshotAttachmentFromPath(screenshot.path, localeRef.current);

        setQaAttachments((current) => {
          const attachmentKey = `${attachment.filePath || attachment.name}:${attachment.size}`;

          if (
            current.some(
              (item) => `${item.filePath || item.name}:${item.size}` === attachmentKey,
            )
          ) {
            return current;
          }

          return [...current, attachment];
        });
        setStatusMessage(
          lRef.current(`已添加系统截图：${attachment.name}`, `Screenshot attached: ${attachment.name}`),
        );
      } catch (nextError) {
        setQaError(
          nextError instanceof Error ? nextError.message : lRef.current('系统截图失败', 'System screenshot failed'),
        );
      } finally {
        setCapturingScreenshot(false);
      }
    }, [capturingScreenshot, lRef, localeRef, setCapturingScreenshot, setQaAttachments, setQaError, setStatusMessage]);
  const submitQaTurn = useCallback(async (params: {
      rawInput: string;
      baseHistoryMessages: DocumentChatMessage[];
      turnAttachments: DocumentChatAttachment[];
      clearComposer: boolean;
      onAccepted?: () => void;
    }) => {
      const expandedTemplate = expandQuickTemplateCommand(
        params.rawInput,
        settings.qaQuickTemplates ?? [],
      );
      const question = expandedTemplate.expanded.trim();

      if (!currentDocument || !question) {
        return;
      }

      if (!activeQaPreset) {
        setQaError(lRef.current('请先在设置中选择可用的问答模型配置。', 'Select an available QA model preset in Settings first.'));
        onOpenPreferences();
        return;
      }

      if (!qaConfigured) {
        setQaError(lRef.current('问答模型未配置，请先填写 Base URL 和 API Key。', 'The QA model is not configured. Fill in the Base URL and API key first.'));
        onOpenPreferences();
        return;
      }

      const hasImageAttachment = params.turnAttachments.some(
        (item) => item.kind === 'image' || item.kind === 'screenshot',
      );
      if (hasImageAttachment && activeQaPreset.supportsVision !== true) {
        setQaError(
          lRef.current(
            `当前模型「${activeQaPreset.label}」未启用视觉能力，请移除图片附件或在设置中开启视觉支持/切换视觉模型。`,
            `Model "${activeQaPreset.label}" does not support vision. Remove image attachments or enable vision / switch models.`,
          ),
        );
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

      // 在 selected / library 范围发起新会话时，自动归属到跨文献全局会话。
      const resolvedScopeType: QaSessionScopeType =
        currentSession.messages.length === 0 && (qaScopeMode === 'selected' || qaScopeMode === 'library')
          ? 'global'
          : (currentSession.scopeType === 'global' ? 'global' : 'paper');
      const resolvedWorkspaceId =
        resolvedScopeType === 'global'
          ? null
          : (currentSession.workspaceId || currentDocument.workspaceId);

      const nextUserMessage = createChatMessage('user', question, {
        attachments: params.turnAttachments,
        modelId: activeQaPreset.id,
        modelLabel: activeQaPreset.label,
      });
      const nextMessages: DocumentChatMessage[] = [
        ...params.baseHistoryMessages,
        nextUserMessage,
      ];
      const nextAssistantMessage = createChatMessage('assistant', '', {
        modelId: activeQaPreset.id,
        modelLabel: activeQaPreset.label,
        renderMode: qaAnswerRenderMode,
      });
      const streamingMessages: DocumentChatMessage[] = [
        ...nextMessages,
        nextAssistantMessage,
      ];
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
            : buildQaSessionTitle(localeRef.current, nextMessages),
        createdAt: currentSession.createdAt || nextUserMessage.createdAt,
        updatedAt: nextAssistantMessage.createdAt,
        messages: streamingMessages,
      };

      upsertSessionInLocalState(pendingSession);
      // 立即将已提交的用户问题持久化到 SQLite（自动过滤空 assistant 占位）。
      persistSessionToSqlite(pendingSession, { pruneRemovedMessages: true });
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
      setRetrievalTrace(null);
      setRetrievalRound(0);
      setRetrievalMaxRounds(0);
      setRetrievalSteps([]);
      setRetrievalCitations([]);

      const requestGeneration = qaHistoryGenerationRef.current;
      const controller = new AbortController();
      qaAbortControllersRef.current.set(currentSession.id, controller);
      const isRequestCurrent = () =>
        !controller.signal.aborted &&
        qaHistoryGenerationRef.current === requestGeneration &&
        qaHistoryReadyWorkspaceRef.current === currentDocument.workspaceId;
      let streamedAnswer = '';
      let streamedThinking = '';
      let thinkingStartedAt: number | null = null;
      let thinkingFinishedAt: number | null = null;
      let finalRetrievalTrace: QaRetrievalTrace | undefined;
      // Enriched with qaContext/citations once the request resolves; deltas never rebuild it.
      let streamAssistantMessage: DocumentChatMessage = nextAssistantMessage;
      const commitStreamedAnswer = (answer: string) => {
        streamedAnswer = answer;
        const durationMs =
          thinkingStartedAt !== null
            ? Math.max(0, (thinkingFinishedAt ?? Date.now()) - thinkingStartedAt)
            : undefined;
        const committedSession = buildStreamedQaSession(
          pendingSession,
          nextMessages,
          streamAssistantMessage,
          answer,
          Date.now(),
          streamedThinking.trim()
            ? { thinking: streamedThinking, thinkingDurationMs: durationMs }
            : undefined,
        );
        upsertSessionInLocalState(committedSession);
        // 无论当前 Tab 是否激活（含后台 Tab），流式完成 commit 后立即落盘 SQLite，并更新轻态 localStorage 选中状态。
        persistSessionToSqlite(committedSession, { pruneRemovedMessages: true });
        forceSaveCurrentPaperHistoryRef.current();
      };

      try {
        // 解析轻量确定性指令：@page N / @refs / @notes / @annotations
        let cachedPdfTextForDirective = '';
        if (/@(?:page|p|refs|references)\b/i.test(question) && pdfSource) {
          cachedPdfTextForDirective = await loadCachedPdfDocumentText().catch(() => '');
        }
        const directiveResolution = resolveQaDirectives({
          input: question,
          blocks: blockReparse.effectiveBlocks,
          pdfDocumentText: cachedPdfTextForDirective,
          notes,
          annotations,
          paperWorkspaceId: currentDocument.workspaceId,
          paperItemKey: currentDocument.itemKey,
        });

        // 模型上下文预算：仅在填写 contextWindow 时装箱；未填写时交由服务端处理。
        const contextWindow = Number(activeQaPreset.contextWindow) || 0;
        let tokenBudget: number | undefined;
        if (contextWindow > 0) {
          const outputTokens = Number(activeQaPreset.maxOutputTokens) || 0;
          const historyTokens = estimateRagTokens(
            nextMessages.slice(-12).map((message) => message.content).join('\n'),
          );
          const directiveTokens = estimateRagTokens(directiveResolution.injectedContext);
          const promptOverhead = estimateRagTokens(question) + directiveTokens + 800;
          tokenBudget = contextWindow - outputTokens - historyTokens - promptOverhead;
          if (tokenBudget <= 0) {
            throw new Error(lRef.current(
              '提示、历史消息和输出预算已占满模型上下文窗口，请缩短问题或降低最大输出长度。',
              'The prompt, history, and output budget already fill the model context window. Shorten the question or lower the max output tokens.',
            ));
          }
        }
        const qaRequest = await awaitQaRequest(
          resolveQaRequest(question, {
            tokenBudget,
            signal: controller.signal,
            historyMessages: params.baseHistoryMessages,
          }),
          controller.signal,
        );
        if (!isRequestCurrent()) {
          // 不能静默丢弃：移除空占位并明确告知用户重新发送。
          removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
          if (!controller.signal.aborted) {
            setQaError(
              lRef.current(
                '会话状态已切换，本次回答被丢弃，请重新发送问题。',
                'The chat state changed, so this answer was discarded. Send the question again.',
              ),
            );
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

        streamAssistantMessage = {
          ...nextAssistantMessage,
          qaContext: qaRequest.qaContext,
          citations: qaRequest.citations,
        };
        readerQaStreamStore.start(currentSession.id, nextAssistantMessage.id, {
          qaContext: qaRequest.qaContext,
          citations: qaRequest.citations,
          modelId: activeQaPreset.id,
          modelLabel: activeQaPreset.label,
          renderMode: qaAnswerRenderMode,
        });

        const updateStreamingAnswer = (answer: string) => {
          if (!isRequestCurrent()) {
            return;
          }

          if (thinkingStartedAt !== null && thinkingFinishedAt === null && answer.trim().length > 0) {
            thinkingFinishedAt = Date.now();
          }
          streamedAnswer = answer;
          // Transient per-tab slice: only the streaming bubble re-renders, qaSessions is untouched.
          readerQaStreamStore.update(currentSession.id, nextAssistantMessage.id, answer);
        };

        const updateStreamingThinking = (fullThinking: string) => {
          if (!isRequestCurrent()) {
            return;
          }
          if (thinkingStartedAt === null && fullThinking.length > 0) {
            thinkingStartedAt = Date.now();
          }
          streamedThinking = fullThinking;
          readerQaStreamStore.updateThinking(currentSession.id, nextAssistantMessage.id, fullThinking);
        };

        const updateStreamingCitations = (citations: DocumentChatCitation[], qaContextPatch?: Record<string, unknown>) => {
          if (!isRequestCurrent()) return;
          streamAssistantMessage = {
            ...streamAssistantMessage,
            citations,
            qaContext: streamAssistantMessage.qaContext
              ? { ...streamAssistantMessage.qaContext, ...qaContextPatch }
              : streamAssistantMessage.qaContext,
          };
          setRetrievalCitations(citations);
          readerQaStreamStore.update(currentSession.id, nextAssistantMessage.id, streamedAnswer, {
            citations,
            qaContext: qaContextPatch
              ? { ...qaRequest.qaContext, ...qaContextPatch }
              : qaRequest.qaContext,
          });
        };

        const adaptiveEnabled =
          (qaRetrievalMode ?? settings.qaRetrievalMode ?? 'single') === 'adaptive' &&
          activeQaPreset.supportsTools !== 'off' &&
          qaRagEnabled &&
          settings.localRagEnabled &&
          settings.ragSourceMode !== 'off' &&
          qaRequest.qaContext.retrievalState === 'retrieved' &&
          Boolean(embeddingApiKey.trim() && settings.embeddingBaseUrl.trim() && settings.embeddingModel.trim());

        const answer = await askDocumentOpenAICompatibleStream(
          {
            baseUrl: activeQaPreset.baseUrl,
            apiKey: activeQaPreset.apiKey.trim(),
            model: activeQaPreset.model,
            apiMode: activeQaPreset.apiMode,
            answerRenderMode: qaAnswerRenderMode,
            temperature: getModelRuntimeConfig(settings, 'qa').temperature,
            maxOutputTokens: activeQaPreset.maxOutputTokens,
            reasoningEffort: qaReasoningEffort,
            responseLanguage: settings.uiLanguage === 'en-US' ? 'English' : 'Simplified Chinese',
            additionalInstructions: settings.qaAdditionalInstructions || undefined,
            directiveContext: directiveResolution.injectedContext || undefined,
            qaScopeMode: qaRequest.qaContext.scopeMode,
            title: currentDocument.title,
            authors: currentDocument.creators || undefined,
            year: currentDocument.year || undefined,
            excerptText: selectedExcerpt?.text || undefined,
            documentText: qaRequest.documentText,
            blocks: qaRequest.blocks,
            messages: nextMessages.slice(-12),
            ...(adaptiveEnabled
              ? {
                  adaptiveRetrieval: {
                    enabled: true,
                    maxRounds: settings.qaMaxRounds,
                    maxToolCalls: 10,
                    maxEvidenceTokens: 16_000,
                    scopeMode: qaRequest.qaContext.scopeMode ?? 'current',
                    currentDocumentKey: currentDocument.workspaceId,
                    scopePapers: notePaperCandidates as unknown as Array<Record<string, unknown>>,
                    embedding: {
                      baseUrl: settings.embeddingBaseUrl,
                      apiKey: embeddingApiKey.trim(),
                      model: settings.embeddingModel,
                      dimensions: settings.embeddingDimensions,
                      timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
                    },
                    seedCitations: qaRequest.citations,
                  },
                }
              : {}),
          },
          {
            onDelta: (_delta, fullText) => updateStreamingAnswer(fullText),
            onThinkingDelta: (_delta, fullThinking) => updateStreamingThinking(fullThinking),
            onRoundStart: (round, maxRounds) => {
              setRetrievalRound(round);
              setRetrievalMaxRounds(maxRounds);
            },
            onToolStep: (step) => {
              setRetrievalSteps((current) => {
                const index = current.findIndex((item) => item.id === step.id && item.round === step.round);
                if (index < 0) return [...current, step];
                const next = [...current];
                next[index] = step;
                return next;
              });
            },
            onCitationsSnapshot: updateStreamingCitations,
            onDraftTextToStep: (round, text) => {
              setRetrievalTrace((current) => ({
                ...(current ?? {
                  mode: 'adaptive',
                  roundsUsed: round,
                  maxRounds: settings.qaMaxRounds,
                  toolCallCount: 0,
                  totalEvidenceCount: 0,
                  totalDurationMs: 0,
                  steps: [],
                  roundNotes: [],
                }),
                roundNotes: [
                  ...(current?.roundNotes ?? []),
                  { round, text: text.slice(0, 400) },
                ],
              }));
              updateStreamingAnswer('');
            },
            onRetrievalDone: ({ finalCitations, retrievalTrace, fallbackReason }) => {
              if (finalCitations) updateStreamingCitations(finalCitations);
              if (retrievalTrace) {
                finalRetrievalTrace = fallbackReason
                  ? { ...retrievalTrace, fallbackReason }
                  : retrievalTrace;
                streamAssistantMessage = {
                  ...streamAssistantMessage,
                  retrievalTrace: finalRetrievalTrace,
                };
                setRetrievalTrace(finalRetrievalTrace);
              }
            },
          },
          controller.signal,
        );

        if (answer !== streamedAnswer) {
          updateStreamingAnswer(answer);
        }

        if (isRequestCurrent()) {
          // Commit the full answer exactly once; persistence/history never sees per-delta writes.
          commitStreamedAnswer(answer || streamedAnswer);
          const baseStatus = formatQaContextStatus(qaRequest.qaContext, lRef.current);
          const skippedTitles = qaRequest.qaContext?.skippedPaperTitles ?? [];
          const budgetSkipped = qaRequest.qaContext?.budgetSkippedCount ?? 0;
          const extras = [
            ...(directiveResolution.summaryLabels.length > 0
              ? [lRef.current(`已注入 ${directiveResolution.summaryLabels.join(' ')}`, `Pinned ${directiveResolution.summaryLabels.join(' ')}`)]
              : []),
            ...(skippedTitles.length > 0
              ? [lRef.current(`已跳过：${skippedTitles.join('、')}`, `Skipped: ${skippedTitles.join(', ')}`)]
              : []),
            ...(budgetSkipped > 0
              ? [lRef.current(`预算截去 ${budgetSkipped} 条证据`, `${budgetSkipped} evidence section(s) dropped by budget`)]
              : []),
          ];
          setStatusMessage(extras.length > 0 ? `${baseStatus} · ${extras.join(' · ')}` : baseStatus);
        }
      } catch (nextError) {
        if (controller.signal.aborted) {
          return;
        }
        const sessionStillActive = isRequestCurrent();

        if (sessionStillActive) {
          if (streamedAnswer.trim()) {
            // Keep the partial answer that was already streamed (matches the pre-refactor behavior).
            commitStreamedAnswer(streamedAnswer);
          } else {
            removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
          }
          setQaError(nextError instanceof Error ? nextError.message : lRef.current('文档问答失败', 'Document QA failed'));
        }
      } finally {
        readerQaStreamStore.finish(currentSession.id, nextAssistantMessage.id);
        const abortCleanup = resolveReaderQaStreamAbortCleanup({
          aborted: controller.signal.aborted,
          sameGeneration: qaHistoryGenerationRef.current === requestGeneration,
          streamedAnswer,
        });
        if (abortCleanup === 'commit-partial') {
          // Aborting after some tokens keeps them; only an empty answer is dropped.
          commitStreamedAnswer(streamedAnswer);
        } else if (abortCleanup === 'remove-placeholder') {
          if (pendingSession.scopeType === 'global' || (pendingSession.workspaceId && pendingSession.workspaceId !== currentDocument.workspaceId)) {
            removePlaceholderInLocalState(pendingSession, nextAssistantMessage.id);
          } else {
            setQaSessions((current) => removeFailedQaAssistantPlaceholder(current, currentSession.id, nextAssistantMessage.id));
          }
        }
        if (qaAbortControllersRef.current.get(currentSession.id) === controller) {
          qaAbortControllersRef.current.delete(currentSession.id);
        }
        if (qaHistoryGenerationRef.current === requestGeneration) {
          setQaRunningSessionIds((current) => current.filter((sessionId) => sessionId !== currentSession.id));
        }
      }
    }, [
      activeQaPreset,
      activeQaSession,
      annotations,
      blockReparse.effectiveBlocks,
      currentDocument,
      forceSaveCurrentPaperHistoryRef,
      lRef,
      loadCachedPdfDocumentText,
      localeRef,
      notes,
      onOpenPreferences,
      pdfSource,
      persistSessionToSqlite,
      qaAbortControllersRef,
      qaAnswerRenderMode,
      qaConfigured,
      qaHistoryGenerationRef,
      qaHistoryReadyWorkspaceRef,
      qaReasoningEffort,
      qaRunningSessionIds,
      qaScopeMode,
      qaScopePaperIds,
      qaRetrievalMode,
      removePlaceholderInLocalState,
      resolveQaRequest,
      selectedExcerpt?.text,
      setQaAttachments,
      setQaDraftsBySessionId,
      setQaError,
      setQaInput,
      setQaRunningSessionIds,
      setRetrievalCitations,
      setRetrievalMaxRounds,
      setRetrievalRound,
      setRetrievalSteps,
      setRetrievalTrace,
      setQaSessions,
      setSelectedQaSessionId,
      setStatusMessage,
      settings,
      upsertSessionInLocalState,
    ]);
  const handleSubmitQa = useCallback(async (inputOverride?: string, onAccepted?: () => void) => {
      const currentSession = activeQaSession ?? createQaSession(localeRef.current);
      await submitQaTurn({
        rawInput: inputOverride ?? qaInput,
        baseHistoryMessages: currentSession.messages,
        turnAttachments: qaAttachments,
        clearComposer: true,
        onAccepted,
      });
    }, [activeQaSession, localeRef, qaAttachments, qaInput, submitQaTurn]);
  const handleRegenerateQaMessage = useCallback(
      (messageId: string) => {
        if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
        const targetIndex = activeQaSession.messages.findIndex((msg) => msg.id === messageId);
        if (targetIndex < 0) return;

        let userIndex = -1;
        for (let i = targetIndex - 1; i >= 0; i -= 1) {
          if (activeQaSession.messages[i].role === 'user') {
            userIndex = i;
            break;
          }
        }
        if (userIndex < 0) return;
        const userMessage = activeQaSession.messages[userIndex];
        const baseHistory = activeQaSession.messages.slice(0, userIndex);
        void submitQaTurn({
          rawInput: userMessage.content,
          baseHistoryMessages: baseHistory,
          turnAttachments: userMessage.attachments ?? [],
          clearComposer: false,
        });
      },
      [activeQaSession, qaRunningSessionIds, submitQaTurn],
    );
  const handleEditAndResendQaMessage = useCallback(
      (messageId: string, nextContent: string) => {
        if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
        const trimmed = nextContent.trim();
        if (!trimmed) return;
        const targetIndex = activeQaSession.messages.findIndex((msg) => msg.id === messageId);
        if (targetIndex < 0) return;
        const userMessage = activeQaSession.messages[targetIndex];
        const baseHistory = activeQaSession.messages.slice(0, targetIndex);
        void submitQaTurn({
          rawInput: trimmed,
          baseHistoryMessages: baseHistory,
          turnAttachments: userMessage.attachments ?? [],
          clearComposer: false,
        });
      },
      [activeQaSession, qaRunningSessionIds, submitQaTurn],
    );
  const handleDeleteQaMessage = useCallback(
      (messageId: string) => {
        if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
        const idx = activeQaSession.messages.findIndex((msg) => msg.id === messageId);
        if (idx < 0) return;

        const target = activeQaSession.messages[idx];
        const removeIds = new Set<string>([target.id]);
        if (target.role === 'user' && activeQaSession.messages[idx + 1]?.role === 'assistant') {
          removeIds.add(activeQaSession.messages[idx + 1].id);
        } else if (target.role === 'assistant' && idx > 0 && activeQaSession.messages[idx - 1]?.role === 'user') {
          removeIds.add(activeQaSession.messages[idx - 1].id);
        }

        const remaining = activeQaSession.messages.filter((msg) => !removeIds.has(msg.id));
        const updatedSession: DocumentChatSession = {
          ...activeQaSession,
          messages: remaining,
          updatedAt: Date.now(),
        };
        upsertSessionInLocalState(updatedSession);
        persistSessionToSqlite(updatedSession, { pruneRemovedMessages: true });
        forceSaveCurrentPaperHistoryRef.current();
        setStatusMessage(lRef.current('已删除该轮对话', 'Deleted conversation turn'));
      },
      [
        activeQaSession,
        forceSaveCurrentPaperHistoryRef,
        lRef,
        persistSessionToSqlite,
        qaRunningSessionIds,
        setStatusMessage,
        upsertSessionInLocalState,
      ],
    );
  const handleStopQa = useCallback(() => {
      if (selectedQaSessionId) qaAbortControllersRef.current.get(selectedQaSessionId)?.abort();
    }, [qaAbortControllersRef, selectedQaSessionId]);
  const effect_244 = useCallback(() => {
    const workspaceId = currentDocument.workspaceId;
    const existingTab = getReaderQaTabSnapshot(tabId);
    const previousWorkspaceId = qaAbortWorkspaceRef.current;
    qaAbortWorkspaceRef.current = workspaceId;
    qaHistoryGenerationRef.current += 1;
    const loadGeneration = qaHistoryGenerationRef.current;

    const workspaceChanged = (previousWorkspaceId !== null && previousWorkspaceId !== workspaceId)
      || Boolean(existingTab?.workspaceId && existingTab.workspaceId !== workspaceId);
    if (workspaceChanged) {
      for (const controller of qaAbortControllersRef.current.values()) controller.abort();
      qaAbortControllersRef.current.clear();
    }

    if (!workspaceId) {
      qaHistoryReadyWorkspaceRef.current = '';
      qaHistoryExpectedRef.current = null;
      return;
    }

    if (existingTab?.workspaceId === workspaceId) {
      // The tab was unmounted while hidden but its live slice (including an
      // in-flight answer) is still valid; do not overwrite it with old history.
      qaHistoryReadyWorkspaceRef.current = workspaceId;
      qaHistoryExpectedRef.current = null;
      if (isQaSessionSqliteAvailable()) {
        void listQaSessions({ scopeType: 'global', includeMessages: true })
          .then((globalRows) => {
            if (qaHistoryGenerationRef.current !== loadGeneration) return;
            const runningSet = new Set(qaRunningSessionIdsRef.current);
            setQaGlobalSessions((current) => {
              const byId = new Map(globalRows.map((item) => [item.id, item]));
              for (const local of current) {
                if (runningSet.has(local.id)) byId.set(local.id, local);
              }
              const next = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
              qaGlobalSessionsRef.current = next;
              return next;
            });
          })
          .catch(() => undefined);
      }
      return;
    }

    qaHistoryReadyWorkspaceRef.current = '';
    const history = loadPaperHistory(workspaceId);

    if (!isQaSessionSqliteAvailable()) {
      const restoredQa = restorePaperQaHistory(
        history,
        () => createQaSession(localeRef.current, { scopeType: 'paper', workspaceId }),
        selectedQaPresetIdRef.current,
      );

      qaHistoryExpectedRef.current = {
        workspaceId,
        qaSessions: restoredQa.qaSessions,
        selectedQaSessionId: restoredQa.selectedQaSessionId,
      };
      setQaWorkspaceId(workspaceId);
      setQaSessions(restoredQa.qaSessions);
      setQaGlobalSessions([]);
      setQaExternalSession(null);
      setSelectedQaSessionId(restoredQa.selectedQaSessionId);
      setSelectedQaPresetId(restoredQa.selectedQaPresetId);
      setQaInput('');
      setQaAttachments([]);
      setQaRunningSessionIds([]);
      setQaError('');
      qaHistoryReadyWorkspaceRef.current = workspaceId;
      qaHistoryExpectedRef.current = null;
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        await ensureQaSessionsMigratedToSqlite();
        const [paperRows, globalRows] = await Promise.all([
          listQaSessions({ scopeType: 'paper', workspaceId, includeMessages: true }),
          listQaSessions({ scopeType: 'global', includeMessages: true }),
        ]);

        if (cancelled || qaHistoryGenerationRef.current !== loadGeneration) {
          return;
        }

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
        const nextPaperSessions =
          normalizedPaper.length > 0
            ? normalizedPaper
            : [createQaSession(localeRef.current, { scopeType: 'paper', workspaceId })];

        const preferredId = history?.selectedQaSessionId?.trim() || '';
        const selectedId =
          preferredId &&
          (nextPaperSessions.some((item) => item.id === preferredId) ||
            normalizedGlobal.some((item) => item.id === preferredId))
            ? preferredId
            : nextPaperSessions[0]?.id ?? normalizedGlobal[0]?.id ?? '';
        const restoredPresetId =
          history?.selectedQaPresetId?.trim() ||
          nextPaperSessions[0]?.presetId ||
          selectedQaPresetIdRef.current;

        qaHistoryExpectedRef.current = {
          workspaceId,
          qaSessions: nextPaperSessions,
          selectedQaSessionId: selectedId,
        };
        setQaWorkspaceId(workspaceId);
        setQaSessions(nextPaperSessions);
        setQaGlobalSessions(normalizedGlobal);
        setQaExternalSession(null);
        setSelectedQaSessionId(selectedId);
        setSelectedQaPresetId(restoredPresetId);
        setQaInput('');
        setQaAttachments([]);
        setQaRunningSessionIds([]);
        setQaError('');
        qaHistoryReadyWorkspaceRef.current = workspaceId;
        qaHistoryExpectedRef.current = null;
      } catch (loadError) {
        if (cancelled || qaHistoryGenerationRef.current !== loadGeneration) {
          return;
        }
        console.warn('[qa-sessions] SQLite session load failed; using local fallback.', loadError);
        const restoredQa = restorePaperQaHistory(
          history,
          () => createQaSession(localeRef.current, { scopeType: 'paper', workspaceId }),
          selectedQaPresetIdRef.current,
        );
        qaHistoryExpectedRef.current = {
          workspaceId,
          qaSessions: restoredQa.qaSessions,
          selectedQaSessionId: restoredQa.selectedQaSessionId,
        };
        setQaWorkspaceId(workspaceId);
        setQaSessions(restoredQa.qaSessions);
        setQaGlobalSessions([]);
        setQaExternalSession(null);
        setSelectedQaSessionId(restoredQa.selectedQaSessionId);
        setSelectedQaPresetId(restoredQa.selectedQaPresetId);
        setQaInput('');
        setQaAttachments([]);
        setQaRunningSessionIds([]);
        setQaError('');
        qaHistoryReadyWorkspaceRef.current = workspaceId;
        qaHistoryExpectedRef.current = null;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currentDocument.workspaceId]);
  const effect_245 = useCallback(() => {
    const expected = qaHistoryExpectedRef.current;

    if (!expected || expected.workspaceId !== currentDocument.workspaceId) {
      return;
    }

    // zustand 写入是同步的：slice 的 workspaceId 已对齐就说明恢复已落地。
    // 不再比较会话数组引用，避免别的写入（初始会话、范围切换）让就绪标记永远对不上。
    if (!isQaHistoryRestoreReady(getReaderQaTabSnapshot(tabId), expected.workspaceId)) {
      return;
    }

    qaHistoryReadyWorkspaceRef.current = expected.workspaceId;
    qaHistoryExpectedRef.current = null;
  }, [currentDocument.workspaceId, qaHistoryExpectedRef, qaHistoryReadyWorkspaceRef, tabId]);
  const effect_qaSessionSync = useCallback(() => {
    const workspaceId = currentDocument.workspaceId;
    if (!workspaceId) return undefined;

    return subscribeQaSessionMutations((event) => {
      const runningSet = new Set(qaRunningSessionIdsRef.current);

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
    });
  }, [
    currentDocument.workspaceId,
    qaExternalSessionRef,
    qaGlobalSessionsRef,
    qaRunningSessionIdsRef,
    qaSessionsRef,
    setQaExternalSession,
    setQaGlobalSessions,
    setQaSessions,
  ]);
  useEffect(effect_qaSessionSync, [effect_qaSessionSync]);

  const activateExternalGlobalQaSession = useCallback(
    async (detail: OpenGlobalQaSessionEventDetail) => {
      if (!detail?.sessionId) return;
      let targetSession =
        qaGlobalSessionsRef.current.find((item) => item.id === detail.sessionId) ?? null;
      if (!targetSession && isQaSessionSqliteAvailable()) {
        try {
          targetSession = await getQaSession(detail.sessionId);
        } catch (err) {
          console.warn('[qa-sessions] Failed to load global QA session.', err);
        }
      }
      if (!targetSession) {
        targetSession = createQaSession(localeRef.current, {
          title: detail.title?.trim() || lRef.current('跨文献问答', 'Cross-Paper QA'),
          scopeType: 'global',
          workspaceId: null,
          ragScopeMode: 'selected',
          ragScopePaperIds: detail.paperIds,
          presetId: selectedQaPresetIdRef.current || null,
        });
        targetSession = {
          ...targetSession,
          id: detail.sessionId,
        };
      }
      upsertSessionInLocalState(targetSession);
      qaScopeSessionIdRef.current = targetSession.id;
      setSelectedQaSessionId(targetSession.id);
      setQaScopeMode('selected');
      setQaScopePaperIds(detail.paperIds);
      setQaRagEnabled(true);
      setAssistantActivePanel('chat');
      if (detail.initialPrompt) {
        setQaInput(detail.initialPrompt);
      }
      bumpChatFocusSignal();
    },
    [
      bumpChatFocusSignal,
      lRef,
      qaGlobalSessionsRef,
      qaScopeSessionIdRef,
      selectedQaPresetIdRef,
      setAssistantActivePanel,
      setQaInput,
      setQaRagEnabled,
      setQaScopeMode,
      setQaScopePaperIds,
      setSelectedQaSessionId,
      upsertSessionInLocalState,
    ],
  );

  useEffect(() => {
    if (!isActive) return undefined;
    const pending = consumePendingGlobalQaSession();
    if (pending) {
      void activateExternalGlobalQaSession(pending);
    }
    const handleOpenGlobalQa = (event: Event) => {
      const detail = (event as CustomEvent<OpenGlobalQaSessionEventDetail>).detail;
      if (!detail?.sessionId) return;
      consumePendingGlobalQaSession();
      void activateExternalGlobalQaSession(detail);
    };
    window.addEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQa);
    return () => window.removeEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQa);
  }, [activateExternalGlobalQaSession, isActive]);
  const handleAssistantQaSubmit = useCallback(
      (inputOverride?: string, onAccepted?: () => void) => {
        void handleSubmitQa(inputOverride, onAccepted);
      },
      [handleSubmitQa],
    );
  const handleAssistantSelectImageAttachments = useCallback(() => {
      void handleSelectQaAttachments('image');
    }, [handleSelectQaAttachments]);
  const handleAssistantSelectFileAttachments = useCallback(() => {
      void handleSelectQaAttachments('file');
    }, [handleSelectQaAttachments]);
  const handleAssistantCaptureScreenshot = useCallback(() => {
      void handleCaptureSystemScreenshotNative();
    }, [handleCaptureSystemScreenshotNative]);
  const handleAssistantUpdateNote = useCallback(
      (noteId: string, patch: UpdateNoteRequest, options?: NoteMutationOptions) =>
        handleUpdateNote(noteId, patch, options),
      [handleUpdateNote],
    );
  const handleAssistantDeleteNote = useCallback((noteId: string) => {
      void handleDeleteNote(noteId);
    }, [handleDeleteNote]);
  const handleAssistantAddSelectionToNote = useCallback(() => {
      void handleAddSelectionToNote();
    }, [handleAddSelectionToNote]);
  const handleAssistantTranslateSelectedExcerpt = useCallback(() => {
      void handleTranslateSelectedExcerpt();
    }, [handleTranslateSelectedExcerpt]);
  const assistantSidebarProps = useMemo(
      () =>
        buildReaderAssistantSidebarProps({
          l: readerLocaleText,
          activePanel: assistantActivePanel,
          onActivePanelChange: setAssistantActivePanel,
          currentDocument,
          documentSource,
          currentPdfName,
          currentJsonName,
          blockCount: flatBlocks.length,
          translatedCount,
          statusMessage,
          hasBlocks: flatBlocks.length > 0,
          aiConfigured,
          notes,
          activeNoteId,
          notePaperCandidates,
          notesLoading,
          notesSaving,
          notesError,
          pendingAnchorInsert: pendingNoteAnchorInsert,
          onPendingAnchorInsertHandled: handlePendingNoteAnchorInsertHandled,
          noteEditorSourceId: readerNoteEditorSourceId,
          externalUpdateNote: readerNoteExternalUpdate,
          onExternalUpdateApply: handleReaderNoteExternalUpdateApply,
          qaSessions,
          qaGlobalSessions,
          activeQaSession,
          currentPaperWorkspaceId: currentDocument.workspaceId,
          selectedQaSessionId,
          qaMessages,
          qaInput,
          qaAttachments,
          qaModelPresets,
          selectedQaPresetId,
          qaRagEnabled,
          qaRetrievalMode: qaRetrievalMode ?? settings.qaRetrievalMode,
          retrievalRound,
          retrievalMaxRounds,
          retrievalSteps,
          retrievalCitations,
          retrievalTrace,
          qaScopeMode,
          qaScopePaperIds,
          qaScopePaperOptions,
          qaScopeCategories: libraryCategories,
          qaQuickTemplates: settings.qaQuickTemplates ?? [],
          qaAnswerRenderMode,
          qaReasoningEffort,
          qaLoading: selectedQaSessionLoading,
          qaRunningSessionIds,
          qaError,
          screenshotLoading: screenshotBusy,
          chatFocusSignal,
          activeNoteTitle,
          onQaInputChange: setQaInput,
          onQaSubmit: handleAssistantQaSubmit,
          onQaStop: handleStopQa,
          onQaPresetChange: handleQaPresetChange,
          onQaRagEnabledChange: setQaRagEnabled,
          onQaRetrievalModeChange: setQaRetrievalMode,
          onQaScopeChange: updateQaScope,
          onQaAnswerRenderModeChange: setQaAnswerRenderMode,
          onQaReasoningEffortChange: setQaReasoningEffort,
          onQaSessionCreate: handleCreateQaSession,
          onQaSessionSelect: handleSelectQaSession,
          onQaSessionRename: handleRenameQaSession,
          onQaSessionDelete: handleDeleteQaSession,
          onQaSearchSessions: handleSearchQaSessions,
          onQaRefreshSessions: handleRefreshQaSessions,
          resolvePaperTitleByWorkspaceId,
          onQaExportSessionMarkdown: (sessionId?: string) => void handleExportQaSessionMarkdown(sessionId),
          onQaSaveSessionAsNote: handleSaveSessionAsNote,
          onQaRegenerateMessage: handleRegenerateQaMessage,
          onQaEditAndResendMessage: handleEditAndResendQaMessage,
          onQaDeleteMessage: handleDeleteQaMessage,
          onSelectImageAttachments: handleAssistantSelectImageAttachments,
          onSelectFileAttachments: handleAssistantSelectFileAttachments,
          onAddAttachments: handleAddQaAttachments,
          onCaptureScreenshot: handleAssistantCaptureScreenshot,
          onRemoveAttachment: handleRemoveAttachment,
          onCitationClick: handleSelectQaCitation,
          onCitationOpenInNewTab: handleOpenCitationInNewTab,
          onCitationContext: handlePreviewQaCitationContext,
          onCreateStandaloneNote: handleCreateStandaloneNote,
          onSelectNote: handleSelectNote,
          onUpdateNote: handleAssistantUpdateNote,
          onDeleteNote: handleAssistantDeleteNote,
          onJumpToNoteAnchor: handleJumpToNoteAnchor,
          onNotePaperClick,
          onAddSelectionToNote: handleAssistantAddSelectionToNote,
          onSaveAssistantMessageAsNote: handleSaveAssistantMessageAsNote,
          onAppendAssistantMessageToNote: handleAppendAssistantMessageToNote,
          selectedExcerpt,
          selectedExcerptTranslation,
          selectedExcerptTranslating,
          selectedExcerptError,
          onAppendSelectedExcerptToQa: handleAppendSelectedExcerptToQa,
          onTranslateSelectedExcerpt: handleAssistantTranslateSelectedExcerpt,
          onClearSelectedExcerpt: handleClearSelectedExcerpt,
          onOpenPreferences,
        }),
      [
        activeNoteId,
        activeNoteTitle,
        activeQaSession,
        aiConfigured,
        assistantActivePanel,
        chatFocusSignal,
        currentDocument,
        currentJsonName,
        currentPdfName,
        documentSource,
        flatBlocks.length,
        handleAddQaAttachments,
        handleAppendAssistantMessageToNote,
        handleAssistantAddSelectionToNote,
        handleAppendSelectedExcerptToQa,
        handleAssistantCaptureScreenshot,
        handleClearSelectedExcerpt,
        handleCreateQaSession,
        handleCreateStandaloneNote,
        handleAssistantDeleteNote,
        handleDeleteQaMessage,
        handleDeleteQaSession,
        handleEditAndResendQaMessage,
        handleExportQaSessionMarkdown,
        handleJumpToNoteAnchor,
        handleOpenCitationInNewTab,
        onNotePaperClick,
        handlePendingNoteAnchorInsertHandled,
        handleQaPresetChange,
        handleReaderNoteExternalUpdateApply,
        handleRegenerateQaMessage,
        handleRemoveAttachment,
        handleRenameQaSession,
        handleAssistantSelectFileAttachments,
        handleAssistantSelectImageAttachments,
        handleSaveAssistantMessageAsNote,
        handleSaveSessionAsNote,
        handleSelectNote,
        handleSelectQaAttachments,
        handleSelectQaCitation,
        handlePreviewQaCitationContext,
        handleRefreshQaSessions,
        handleSearchQaSessions,
        handleSelectQaSession,
        handleAssistantQaSubmit,
        handleStopQa,
        handleAssistantTranslateSelectedExcerpt,
        handleAssistantUpdateNote,
        libraryCategories,
        notePaperCandidates,
        notes,
        notesError,
        notesLoading,
        notesSaving,
        onOpenPreferences,
        pendingNoteAnchorInsert,
        qaAnswerRenderMode,
        qaAttachments,
        qaError,
        qaRunningSessionIds,
        selectedQaSessionLoading,
        qaMessages,
        qaModelPresets,
        qaRagEnabled,
        qaRetrievalMode,
        retrievalRound,
        retrievalMaxRounds,
        retrievalSteps,
        retrievalCitations,
        retrievalTrace,
        qaReasoningEffort,
        qaScopeMode,
        qaScopePaperIds,
        qaScopePaperOptions,
        qaInput,
        qaGlobalSessions,
        qaSessions,
        readerLocaleText,
        readerNoteExternalUpdate,
        readerNoteEditorSourceId,
        resolvePaperTitleByWorkspaceId,
        screenshotBusy,
        selectedExcerpt,
        selectedExcerptError,
        selectedExcerptTranslating,
        selectedExcerptTranslation,
        selectedQaPresetId,
        selectedQaSessionId,
        setAssistantActivePanel,
        setQaAnswerRenderMode,
        setQaInput,
        setQaRagEnabled,
        setQaRetrievalMode,
        setQaReasoningEffort,
        settings.qaQuickTemplates,
        statusMessage,
        translatedCount,
        updateQaScope,
      ],
    );
  const effect_265 = useCallback(() => {
    const signature = `${document.workspaceId}::${document.attachmentKey ?? ''}`;

    if (lastDocumentSignatureRef.current === signature) {
      return;
    }

    lastDocumentSignatureRef.current = signature;
    pdfTextCacheRef.current = createPdfTextCache();
    setQaRagEnabled(true);
    void openDocumentItem();
  }, [
    document.attachmentKey,
    document.workspaceId,
    lastDocumentSignatureRef,
    openDocumentItem,
    pdfTextCacheRef,
    setQaRagEnabled,
  ]);
  const handleBridgeTranslate = useCallback(() => {
      void handleTranslateDocument();
    }, [handleTranslateDocument]);
  const handleBridgeCancelTranslate = useCallback(() => {
      handleCancelDocumentTranslation();
    }, [handleCancelDocumentTranslation]);
  const handleBridgeCloudParse = useCallback(() => {
      void handleCloudParse();
    }, [handleCloudParse]);
  const handleBridgeGenerateSummary = useCallback(() => {
      void handleGeneratePaperSummary();
    }, [handleGeneratePaperSummary]);
  // 任一问答会话在跑都算该标签 busy：切换标签不会中止回答，标签不能被挂载预算卸载。
  const qaRunning = qaRunningSessionIds.length > 0;
  const bridgeState = useMemo<ReaderTabBridgeState>(
      () => ({
        translating,
        qaRunning,
        translatedCount,
        assistantSidebarProps,
        onDetachAssistant: handleOpenFloatingAssistant,
        onAttachAssistant: handleAttachAssistant,
        onTranslate: handleBridgeTranslate,
        onCancelTranslate: handleBridgeCancelTranslate,
        onClearTranslations: handleClearTranslations,
        onCloudParse: handleBridgeCloudParse,
        onGenerateSummary: handleBridgeGenerateSummary,
      }),
      [
        assistantSidebarProps,
        handleAttachAssistant,
        handleBridgeCancelTranslate,
        handleBridgeCloudParse,
        handleBridgeGenerateSummary,
        handleBridgeTranslate,
        handleClearTranslations,
        handleOpenFloatingAssistant,
        qaRunning,
        translatedCount,
        translating,
      ],
    );
  const effect_277 = useCallback(() => {
    onBridgeStateChange(tabId, bridgeState);

    return () => {
      onBridgeStateChange(tabId, null);
    };
  }, [bridgeState, onBridgeStateChange, tabId]);

  return { activeNoteTitle, assistantSidebarProps, bridgeState, chatFocusSignal, effect_116, effect_117, effect_236, effect_244, effect_245, effect_265, effect_277, handleAddQaAttachments, handleAskAiAboutBlock, handleAssistantAddSelectionToNote, handleAssistantCaptureScreenshot, handleAssistantDeleteNote, handleAssistantQaSubmit, handleAssistantSelectFileAttachments, handleAssistantSelectImageAttachments, handleAssistantTranslateSelectedExcerpt, handleAssistantUpdateNote, handleAttachAssistant, handleBridgeCancelTranslate, handleBridgeCloudParse, handleBridgeGenerateSummary, handleBridgeTranslate, handleCaptureSystemScreenshotNative, handleCreateQaSession, handleDeleteQaMessage, handleDeleteQaSession, handleEditAndResendQaMessage, handleExportQaSessionMarkdown, handleLocateRagContextSlice, handleOpenCitationInNewTab, handleOpenFloatingAssistant, handlePreviewQaCitationContext, handleQaPresetChange, handleRefreshQaSessions, handleRegenerateQaMessage, handleRemoveAttachment, handleRenameQaSession, handleSearchQaSessions, handleSelectQaAttachments, handleSelectQaCitation, handleSelectQaSession, handleStopQa, handleSubmitQa, qaScopePaperOptions, ragContextCitation, resolvePaperTitleByWorkspaceId, resolveQaRequest, selectedQaSessionLoading, setRagContextCitation, updateQaScope };
}

export type ReaderQaApi = ReturnType<typeof useReaderQa>;
