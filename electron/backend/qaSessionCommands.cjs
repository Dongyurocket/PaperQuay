'use strict';

/**
 * 侧边 QA 会话 SQLite 存储的 IPC 命令工厂。
 *
 * @param {{ qaSessionStore: ReturnType<import('./qaSessionStore.cjs').createQaSessionStore> }} context
 */
function createQaSessionCommands(context) {
  const { qaSessionStore } = context;

  return {
    /**
     * @param {{ scopeType?: 'paper' | 'global' | 'all', workspaceId?: string | null, includeMessages?: boolean, limit?: number, offset?: number }} [args]
     */
    qa_sessions_list(args = {}) {
      return qaSessionStore.listSessions({
        scopeType: args.scopeType,
        workspaceId: args.workspaceId ?? null,
        includeMessages: args.includeMessages,
        limit: args.limit,
        offset: args.offset,
      });
    },

    /**
     * @param {{ sessionId: string }} args
     */
    qa_sessions_get(args) {
      return qaSessionStore.getSession(args.sessionId);
    },

    /**
     * @param {{ session: Record<string, unknown>, pruneRemovedMessages?: boolean }} args
     */
    qa_sessions_upsert(args) {
      return qaSessionStore.upsertSession(args.session, {
        pruneRemovedMessages: args.pruneRemovedMessages,
      });
    },

    /**
     * @param {{ sessionId: string, title: string }} args
     */
    qa_sessions_rename(args) {
      return qaSessionStore.renameSession(args.sessionId, args.title);
    },

    /**
     * @param {{ sessionId: string }} args
     */
    qa_sessions_delete(args) {
      return qaSessionStore.deleteSession(args.sessionId);
    },

    /**
     * @param {{ query: string, scopeType?: 'paper' | 'global' | 'all', workspaceId?: string | null, limit?: number }} args
     */
    qa_sessions_search(args) {
      return qaSessionStore.searchSessions({
        query: args.query,
        scopeType: args.scopeType,
        workspaceId: args.workspaceId ?? null,
        limit: args.limit,
      });
    },

    /**
     * @param {{ sessions: Array<Record<string, unknown>>, conflictStrategy?: 'keep-newer' | 'skip-existing' | 'overwrite' }} args
     */
    qa_sessions_import_batch(args) {
      return qaSessionStore.importSessionsBatch({
        sessions: args.sessions,
        conflictStrategy: args.conflictStrategy,
      });
    },
  };
}

module.exports = { createQaSessionCommands };
