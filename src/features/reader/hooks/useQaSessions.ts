import { useCallback, useEffect, useMemo } from 'react';
import {
  consumePendingGlobalQaSession,
  OPEN_GLOBAL_QA_SESSION_EVENT,
  type OpenGlobalQaSessionEventDetail,
} from '../../../app/appEvents';
import { copyTextToClipboard } from '../../../utils/clipboard';
import {
  deleteQaSession,
  getQaSession,
  isQaSessionSqliteAvailable,
  listQaSessions,
  renameQaSession,
  searchQaSessions,
  subscribeQaSessionMutations,
  upsertQaSession,
} from '../../../services/qaSessions';
import type {
  DocumentChatSession,
  QaSessionScopeType,
  QaSessionSearchHit,
  ReaderQaScopeMode,
} from '../../../types/reader';
import { loadPaperHistory } from '../../../utils/paperHistory';
import { createQaSession, updateQaSession } from '../documentReaderShared';
import {
  removeFailedQaAssistantPlaceholder,
  removeQaSession,
  resolveQaModelPreset,
  resolveQaSessionSelection,
  stripEmptyAssistantMessages,
} from '../documentReaderQaSessions';
import { getReaderQaTabSnapshot } from '../../../stores/useReaderQaStore';
import { isQaHistoryRestoreReady } from '../readerQaSessionLifecycle';
import { restorePaperQaHistory } from '../documentReaderHistory';
import {
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
} from '../../literature/libraryEvents';
import type { ReaderTabState } from './readerTabContext';
import {
  applyQaSessionMutationEvent,
  buildQaScopePaperOptions,
  enqueueQaSessionPersistence,
  hydrateWorkspaceQaSessionsFromSqlite,
  loadOrCreateExternalGlobalQaSession,
  mergeRefreshedQaSessions,
  removeQaTurnPair,
  resetQaRetrievalUi,
  resolveExportableQaSessionMarkdown,
  resolvePaperTitleForWorkspace,
  searchQaSessionsLocally,
} from './qaHookHelpers';

export function useQaSessions(state: ReaderTabState) {
  const {
    activeQaSession, bumpChatFocusSignal, currentDocument, forceSaveCurrentPaperHistoryRef,
    isActive, lRef, locale, localeRef, notePaperCandidates, onQaActivePresetChange,
    qaAbortControllersRef, qaAbortWorkspaceRef, qaDraftsBySessionId, qaExternalSession,
    qaExternalSessionRef, qaGlobalSessions, qaGlobalSessionsRef, qaHistoryExpectedRef,
    qaHistoryGenerationRef, qaHistoryReadyWorkspaceRef, qaInput, qaModelPresets,
    qaRunningSessionIds, qaRunningSessionIdsRef, qaScopeDocumentsRef, qaScopeMode,
    qaScopePaperIds, qaScopeSessionIdRef, qaSessions, qaSessionsRef, ragBadgeByDocumentKey,
    selectedQaPresetId, selectedQaPresetIdRef, selectedQaSessionId, selectedQaSessionIdRef,
    setAssistantActivePanel, setQaAttachments, setQaDraftsBySessionId, setQaError,
    setQaExternalSession, setQaGlobalSessions, setQaInput, setQaRagEnabled,
    setQaRunningSessionIds, setQaScopeMode, setQaScopePaperIds, setQaSessions,
    setQaWorkspaceId, setRetrievalCitations, setRetrievalMaxRounds, setRetrievalRound,
    setRetrievalSteps, setRetrievalTrace, setSelectedQaPresetId, setSelectedQaSessionId,
    setStatusMessage, tabId,
  } = state;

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
      return qaExternalSessionRef.current?.id === sessionId ? qaExternalSessionRef.current : null;
    },
    [qaExternalSessionRef, qaGlobalSessionsRef, qaSessionsRef],
  );

  const persistSessionToSqlite = useCallback(
    (session: DocumentChatSession, options?: { pruneRemovedMessages?: boolean; silent?: boolean }) => {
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
      enqueueQaSessionPersistence(payload.id, async () => {
        await upsertQaSession(payload, options);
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
      currentDocument.workspaceId, qaExternalSessionRef, qaGlobalSessionsRef, qaSessionsRef,
      setQaExternalSession, setQaGlobalSessions, setQaSessions,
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
      currentDocument.workspaceId, qaExternalSessionRef, qaGlobalSessionsRef, qaSessionsRef,
      setQaExternalSession, setQaGlobalSessions, setQaSessions,
    ],
  );

  const resolvePaperTitleByWorkspaceId = useCallback(
    (workspaceId: string): string | null =>
      resolvePaperTitleForWorkspace(workspaceId, currentDocument, notePaperCandidates),
    [currentDocument, notePaperCandidates],
  );

  useEffect(() => {
    void currentDocument.workspaceId;
    qaScopeDocumentsRef.current.clear();
  }, [currentDocument.workspaceId, qaScopeDocumentsRef]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const clearScopeCache = () => qaScopeDocumentsRef.current.clear();
    const events = [
      NATIVE_PAPER_UPDATED_EVENT,
      LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
      LIBRARY_PAPERS_DELETED_EVENT,
      'paperquay:native-mineru-status-updated',
    ] as const;
    for (const name of events) window.addEventListener(name, clearScopeCache);
    return () => { for (const name of events) window.removeEventListener(name, clearScopeCache); };
  }, [qaScopeDocumentsRef]);

  useEffect(() => {
    if (!activeQaSession || qaScopeSessionIdRef.current === activeQaSession.id) return;
    qaScopeSessionIdRef.current = activeQaSession.id;
    setQaScopeMode(activeQaSession.ragScopeMode ?? 'current');
    setQaScopePaperIds(activeQaSession.ragScopePaperIds ?? []);
  }, [activeQaSession, qaScopeSessionIdRef, setQaScopeMode, setQaScopePaperIds]);

  const updateQaScope = useCallback(
    (mode: ReaderQaScopeMode, paperIds: string[]) => {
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
    },
    [
      currentDocument.workspaceId, findSessionById, persistSessionToSqlite,
      qaScopeSessionIdRef, selectedQaSessionIdRef, setQaScopeMode,
      setQaScopePaperIds, upsertSessionInLocalState,
    ],
  );

  const qaScopePaperOptions = useMemo(
    () => buildQaScopePaperOptions(notePaperCandidates, ragBadgeByDocumentKey),
    [notePaperCandidates, ragBadgeByDocumentKey],
  );

  const clearComposerTransientState = useCallback(() => {
    setQaAttachments([]);
    setQaError('');
    resetQaRetrievalUi({
      setRetrievalTrace, setRetrievalRound, setRetrievalMaxRounds, setRetrievalSteps, setRetrievalCitations,
    });
  }, [
    setQaAttachments, setQaError, setRetrievalCitations, setRetrievalMaxRounds,
    setRetrievalRound, setRetrievalSteps, setRetrievalTrace,
  ]);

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
      clearComposerTransientState();
      setStatusMessage(
        targetScopeType === 'global'
          ? lRef.current('已创建跨文献全局会话', 'Created a new cross-paper global chat')
          : lRef.current('已创建新会话', 'Created a new chat session'),
      );
    },
    [
      clearComposerTransientState, currentDocument.workspaceId, lRef, localeRef, qaInput,
      qaScopeMode, qaScopePaperIds, qaScopeSessionIdRef, selectedQaPresetIdRef,
      selectedQaSessionId, setQaDraftsBySessionId, setQaInput, setQaScopeMode,
      setQaScopePaperIds, setSelectedQaSessionId, setStatusMessage, upsertSessionInLocalState,
    ],
  );

  const handleSelectQaSession = useCallback(
    (sessionId: string, sessionHint?: DocumentChatSession) => {
      if (!sessionId || sessionId === selectedQaSessionId) return;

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
        clearComposerTransientState();
        setStatusMessage(
          lRef.current(`已切换到会话：${resolved.title}`, `Switched to session: ${resolved.title}`),
        );
      };

      const needsHydrate =
        !localSession ||
        (localSession.messages.length === 0 && (localSession.messageCount ?? 0) > 0);

      if (localSession) {
        // 先切换选中态，避免点击卡顿；若缺少消息则随后从 SQLite 拉取回填。
        applySelectedSession(localSession);
        if (!needsHydrate) return;
      }

      if (!isQaSessionSqliteAvailable()) return;
      void getQaSession(sessionId)
        .then((hydrated) => {
          if (!hydrated) return;
          upsertSessionInLocalState(hydrated);
          if (!localSession) applySelectedSession(hydrated);
        })
        .catch((error) => {
          console.warn('[qa-sessions] Failed to load full QA session from SQLite.', error);
        });
    },
    [
      clearComposerTransientState, currentDocument.workspaceId, lRef, qaDraftsBySessionId,
      qaExternalSession, qaExternalSessionRef, qaGlobalSessions, qaGlobalSessionsRef, qaInput,
      qaSessions, qaSessionsRef, selectedQaSessionId, setQaDraftsBySessionId,
      setQaExternalSession, setQaGlobalSessions, setQaInput, setQaSessions,
      setSelectedQaSessionId, setStatusMessage, upsertSessionInLocalState,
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
              if (!renamed) persistSessionToSqlite(updated, { pruneRemovedMessages: false });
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
      const markdown = await resolveExportableQaSessionMarkdown({
        sessionId,
        findSessionById,
        activeQaSession,
        resolvePaperTitle: resolvePaperTitleByWorkspaceId,
        currentDocumentTitle: currentDocument.title,
        locale,
        l: lRef.current,
      });
      if (!markdown) {
        setStatusMessage(lRef.current('当前对话还没有可导出的消息', 'This chat has no messages to export'));
        return;
      }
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
          () => createQaSession(localeRef.current, { scopeType: 'paper', workspaceId: currentDocument.workspaceId }),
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
          const fresh = createQaSession(localeRef.current, { scopeType: 'paper', workspaceId: currentDocument.workspaceId });
          qaSessionsRef.current = [fresh];
          setQaSessions([fresh]);
          fallbackSelectedId = fresh.id;
        }
        setSelectedQaSessionId(fallbackSelectedId);
        setQaInput(qaDraftsBySessionId[fallbackSelectedId] ?? '');
        clearComposerTransientState();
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
      clearComposerTransientState, currentDocument.workspaceId, findSessionById, lRef, localeRef,
      qaDraftsBySessionId, qaExternalSession?.id, qaExternalSessionRef, qaGlobalSessions,
      qaGlobalSessionsRef, qaRunningSessionIds, qaSessions, qaSessionsRef, selectedQaSessionId,
      setQaDraftsBySessionId, setQaExternalSession, setQaGlobalSessions, setQaInput,
      setQaSessions, setSelectedQaSessionId, setStatusMessage,
    ],
  );

  const handleSearchQaSessions = useCallback(
    async (query: string, scope: 'paper' | 'global' | 'all'): Promise<QaSessionSearchHit[]> => {
      const trimmed = query.trim();
      if (isQaSessionSqliteAvailable()) {
        return searchQaSessions({
          query: trimmed,
          scopeType: scope,
          workspaceId: scope === 'paper' ? currentDocument.workspaceId : null,
          limit: 50,
        });
      }
      return searchQaSessionsLocally(trimmed, scope, qaSessionsRef.current, qaGlobalSessionsRef.current);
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
          const next = mergeRefreshedQaSessions(paperRows, current, runningSet, {
            keepBlankLocal: true,
            fallbackToLocalWhenEmpty: true,
          });
          qaSessionsRef.current = next;
          return next;
        });
        setQaGlobalSessions((current) => {
          const next = mergeRefreshedQaSessions(globalRows, current, runningSet, { keepBlankLocal: true });
          qaGlobalSessionsRef.current = next;
          return next;
        });
      })
      .catch(() => undefined);
  }, [
    currentDocument.workspaceId, qaGlobalSessionsRef, qaHistoryReadyWorkspaceRef,
    qaRunningSessionIdsRef, qaSessionsRef, setQaGlobalSessions, setQaSessions,
  ]);

  const handleQaPresetChange = useCallback(
    (presetId: string) => {
      const nextPreset = resolveQaModelPreset(qaModelPresets, presetId);
      if (!nextPreset) return;
      setSelectedQaPresetId(nextPreset.id);
      onQaActivePresetChange(nextPreset.id);
      setStatusMessage(
        lRef.current(`已切换问答模型：${nextPreset.label}`, `Switched QA model: ${nextPreset.label}`),
      );
    },
    [lRef, onQaActivePresetChange, qaModelPresets, setSelectedQaPresetId, setStatusMessage],
  );

  const handleDeleteQaMessage = useCallback(
    (messageId: string) => {
      if (!activeQaSession || qaRunningSessionIds.includes(activeQaSession.id)) return;
      const updatedSession = removeQaTurnPair(activeQaSession, messageId);
      if (!updatedSession) return;
      upsertSessionInLocalState(updatedSession);
      persistSessionToSqlite(updatedSession, { pruneRemovedMessages: true });
      forceSaveCurrentPaperHistoryRef.current();
      setStatusMessage(lRef.current('已删除该轮对话', 'Deleted conversation turn'));
    },
    [
      activeQaSession, forceSaveCurrentPaperHistoryRef, lRef, persistSessionToSqlite,
      qaRunningSessionIds, setStatusMessage, upsertSessionInLocalState,
    ],
  );

  // Hydrate workspace QA sessions and abort in-flight answers only when the document workspace changes.
  useEffect(() => {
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
              const next = mergeRefreshedQaSessions(globalRows, current, runningSet);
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

    const commitRestoredSnapshot = (snapshot: {
      paperSessions: DocumentChatSession[];
      globalSessions: DocumentChatSession[];
      selectedSessionId: string;
      selectedPresetId: string;
    }) => {
      qaHistoryExpectedRef.current = {
        workspaceId,
        qaSessions: snapshot.paperSessions,
        selectedQaSessionId: snapshot.selectedSessionId,
      };
      setQaWorkspaceId(workspaceId);
      setQaSessions(snapshot.paperSessions);
      setQaGlobalSessions(snapshot.globalSessions);
      setQaExternalSession(null);
      setSelectedQaSessionId(snapshot.selectedSessionId);
      setSelectedQaPresetId(snapshot.selectedPresetId);
      setQaInput('');
      setQaAttachments([]);
      setQaRunningSessionIds([]);
      setQaError('');
      qaHistoryReadyWorkspaceRef.current = workspaceId;
      qaHistoryExpectedRef.current = null;
    };

    const applyRestoredLocalFallback = () => {
      const restoredQa = restorePaperQaHistory(
        history,
        () => createQaSession(localeRef.current, { scopeType: 'paper', workspaceId }),
        selectedQaPresetIdRef.current,
      );
      commitRestoredSnapshot({
        paperSessions: restoredQa.qaSessions,
        globalSessions: [],
        selectedSessionId: restoredQa.selectedQaSessionId,
        selectedPresetId: restoredQa.selectedQaPresetId,
      });
    };

    if (!isQaSessionSqliteAvailable()) {
      applyRestoredLocalFallback();
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await hydrateWorkspaceQaSessionsFromSqlite({
          workspaceId,
          history,
          locale: localeRef.current,
          fallbackPresetId: selectedQaPresetIdRef.current,
        });
        if (cancelled || qaHistoryGenerationRef.current !== loadGeneration) return;
        commitRestoredSnapshot(snapshot);
      } catch (loadError) {
        if (cancelled || qaHistoryGenerationRef.current !== loadGeneration) return;
        console.warn('[qa-sessions] SQLite session load failed; using local fallback.', loadError);
        applyRestoredLocalFallback();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    currentDocument.workspaceId, localeRef, qaAbortControllersRef, qaAbortWorkspaceRef,
    qaGlobalSessionsRef, qaHistoryExpectedRef, qaHistoryGenerationRef, qaHistoryReadyWorkspaceRef,
    qaRunningSessionIdsRef, selectedQaPresetIdRef, setQaAttachments, setQaError,
    setQaExternalSession, setQaGlobalSessions, setQaInput, setQaRunningSessionIds,
    setQaSessions, setQaWorkspaceId, setSelectedQaPresetId, setSelectedQaSessionId, tabId,
  ]);

  useEffect(() => {
    void qaSessions;
    void selectedQaSessionId;
    const expected = qaHistoryExpectedRef.current;

    if (!expected || expected.workspaceId !== currentDocument.workspaceId) return;

    // zustand 写入是同步的：slice 的 workspaceId 已对齐就说明恢复已落地。
    // 不再比较会话数组引用，避免别的写入（初始会话、范围切换）让就绪标记永远对不上。
    if (!isQaHistoryRestoreReady(getReaderQaTabSnapshot(tabId), expected.workspaceId)) return;

    qaHistoryReadyWorkspaceRef.current = expected.workspaceId;
    qaHistoryExpectedRef.current = null;
  }, [
    currentDocument.workspaceId, qaHistoryExpectedRef, qaHistoryReadyWorkspaceRef,
    qaSessions, selectedQaSessionId, tabId,
  ]);

  useEffect(() => {
    const workspaceId = currentDocument.workspaceId;
    if (!workspaceId) return undefined;

    return subscribeQaSessionMutations((event) => {
      applyQaSessionMutationEvent({
        event,
        workspaceId,
        runningSet: new Set(qaRunningSessionIdsRef.current),
        qaSessionsRef, qaGlobalSessionsRef, qaExternalSessionRef,
        setQaSessions, setQaGlobalSessions, setQaExternalSession,
      });
    });
  }, [
    currentDocument.workspaceId, qaExternalSessionRef, qaGlobalSessionsRef,
    qaRunningSessionIdsRef, qaSessionsRef, setQaExternalSession, setQaGlobalSessions, setQaSessions,
  ]);

  const activateExternalGlobalQaSession = useCallback(
    async (detail: OpenGlobalQaSessionEventDetail) => {
      if (!detail?.sessionId) return;
      const targetSession = await loadOrCreateExternalGlobalQaSession({
        detail,
        globalSessions: qaGlobalSessionsRef.current,
        locale: localeRef.current,
        presetId: selectedQaPresetIdRef.current || null,
        l: lRef.current,
      });
      upsertSessionInLocalState(targetSession);
      qaScopeSessionIdRef.current = targetSession.id;
      setSelectedQaSessionId(targetSession.id);
      setQaScopeMode('selected');
      setQaScopePaperIds(detail.paperIds);
      setQaRagEnabled(true);
      setAssistantActivePanel('chat');
      if (detail.initialPrompt) setQaInput(detail.initialPrompt);
      bumpChatFocusSignal();
    },
    [
      bumpChatFocusSignal, lRef, localeRef, qaGlobalSessionsRef, qaScopeSessionIdRef,
      selectedQaPresetIdRef, setAssistantActivePanel, setQaInput, setQaRagEnabled,
      setQaScopeMode, setQaScopePaperIds, setSelectedQaSessionId, upsertSessionInLocalState,
    ],
  );

  useEffect(() => {
    if (!isActive) return undefined;
    const pending = consumePendingGlobalQaSession();
    if (pending) void activateExternalGlobalQaSession(pending);
    const handleOpenGlobalQa = (event: Event) => {
      const detail = (event as CustomEvent<OpenGlobalQaSessionEventDetail>).detail;
      if (!detail?.sessionId) return;
      consumePendingGlobalQaSession();
      void activateExternalGlobalQaSession(detail);
    };
    window.addEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQa);
    return () => window.removeEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQa);
  }, [activateExternalGlobalQaSession, isActive]);

  return {
    findSessionById, handleCreateQaSession, handleDeleteQaMessage, handleDeleteQaSession,
    handleExportQaSessionMarkdown, handleQaPresetChange, handleRefreshQaSessions,
    handleRenameQaSession, handleSearchQaSessions, handleSelectQaSession,
    persistSessionToSqlite, qaScopePaperOptions, removePlaceholderInLocalState,
    resolvePaperTitleByWorkspaceId, updateQaScope, upsertSessionInLocalState,
  };
}

export type QaSessionsApi = ReturnType<typeof useQaSessions>;
