'use strict';

const fs = require('node:fs');

/**
 * 知识图谱快照缓存（B8）。
 *
 * 图谱工作区常驻 hidden 挂载，切换工作区、改筛选、重开面板都会重新请求快照；
 * 语义边与引用解析在 1k+ 文献时需要几百毫秒。这里按「数据修订号 + 请求」
 * 缓存最后一次快照：
 *
 * - 修订号来自文献库/笔记库/RAG 库/关系文件/配置文件的 mtime+size；
 * - 渲染层在文献/笔记/RAG 变更事件后显式调用 `knowledge_graph_invalidate_cache`；
 * - TTL 只是兜底，不能依赖它保证一致性。
 *
 * 缓存键使用稳定序列化（对象键排序），避免同一请求因属性顺序不同而漏命中。
 */

const DEFAULT_TTL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 8;

const GRAPH_INVALIDATING_COMMANDS = new Set([
  'app_settings_patch',
  'backup_import_stage',
  'library_add_attachment',
  'library_apply_pdf_asset_names',
  'library_assign_paper_category',
  'library_backfill_author_affiliations',
  'library_batch_delete_papers',
  'library_batch_update_papers',
  'library_clear_paper_rag_index',
  'library_create_category',
  'library_delete_author_alias',
  'library_delete_category',
  'library_delete_paper',
  'library_fetch_all_references',
  'library_fetch_paper_references',
  'library_import_pdfs',
  'library_move_category',
  'library_record_reading',
  'library_relocate_attachment',
  'library_remove_attachment',
  'library_commit_attachment_change',
  'library_reorder_papers',
  'library_rollback_pdf_asset_operation',
  'library_set_category_rag_membership',
  'library_set_paper_categories',
  'library_set_rag_membership',
  'library_update_category',
  'library_update_paper',
  'library_update_settings',
  'library_update_translated_pdf_languages',
  'library_upsert_author_alias',
  'notes_create',
  'notes_delete',
  'notes_empty_trash',
  'notes_folder_create',
  'notes_folder_delete',
  'notes_folder_rename',
  'notes_purge',
  'notes_restore',
  'notes_restore_revision',
  'notes_update',
  'notes_vault_sync_now',
  'rag_attach_chunk_vectors',
  'rag_commit_staged_rebuild',
  'rag_compact_storage',
  'rag_discard_staged_rebuild',
  'rag_fail_staged_rebuild',
  'rag_finalize_document_index',
  'rag_index_document',
  'rag_index_document_lexical',
  'rag_prepare_staged_rebuild',
  'rag_report_document_index_failure',
  'rag_stage_embedded_chunks',
  'rag_stage_reused_chunks',
  'rag_stamp_extractor_version',
  'storage_reclaim',
]);

/**
 * 在文库、笔记、RAG 写入命令成功后主动失效图谱快照缓存，避免在 Windows
 * NTFS -wal mtime 滞后时返回过期快照。
 *
 * @param {Record<string, (...args: any[]) => any>} commands
 * @param {{ invalidate: () => void }} snapshotCache
 */
function wrapGraphInvalidatingCommands(commands, snapshotCache) {
  if (!commands || !snapshotCache || typeof snapshotCache.invalidate !== 'function') {
    return commands;
  }

  for (const name of GRAPH_INVALIDATING_COMMANDS) {
    const original = commands[name];
    if (typeof original !== 'function') continue;

    commands[name] = async function invalidateGraphOnWrite(...args) {
      const result = await original.apply(this, args);
      snapshotCache.invalidate();
      return result;
    };
  }

  return commands;
}

function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function safeStatSignature(stat) {
  if (!stat) return '0:0';
  return `${Math.trunc(Number(stat.mtimeMs) || 0)}:${Math.trunc(Number(stat.size) || 0)}`;
}

function statSignature(filePath, { statSync = fs.statSync } = {}) {
  try {
    return safeStatSignature(statSync(filePath));
  } catch {
    return 'missing';
  }
}

/**
 * 只读五个数据文件的 mtime/size；RAG 库同时看 -wal，因为 worker 提交后主库
 * mtime 可能滞后。文件不存在不视为错误（新安装或尚未建库）。
 */
function computeGraphRevision(appPaths, { statSync = fs.statSync } = {}) {
  // 只读取已知文件；目录 mtime 会被无关缓存写入干扰，不参与修订。
  const files = [
    appPaths?.libraryDatabasePath,
    appPaths?.libraryDatabasePath ? `${appPaths.libraryDatabasePath}-wal` : '',
    appPaths?.notesDatabasePath,
    appPaths?.notesDatabasePath ? `${appPaths.notesDatabasePath}-wal` : '',
    appPaths?.ragDatabasePath,
    appPaths?.ragDatabasePath ? `${appPaths.ragDatabasePath}-wal` : '',
    appPaths?.configPath,
    appPaths?.dataDir ? `${appPaths.dataDir}/paperquay-knowledge-graph-relations.json` : '',
  ].filter(Boolean);

  return files.map((filePath) => statSignature(filePath, { statSync })).join('|');
}

function createGraphSnapshotCache(options = {}) {
  const ttlMs = Math.max(0, Number(options.ttlMs) || DEFAULT_TTL_MS);
  const maxEntries = Math.max(1, Math.trunc(Number(options.maxEntries) || DEFAULT_MAX_ENTRIES));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const entries = new Map();
  let generation = 0;
  let hits = 0;
  let misses = 0;

  const purgeExpired = (timestamp) => {
    for (const [key, entry] of entries) {
      if (timestamp - entry.storedAt > ttlMs) entries.delete(key);
    }
  };

  return {
    get(request, revision) {
      const timestamp = now();
      purgeExpired(timestamp);
      const key = `${revision}\u0000${stableStringify(request ?? {})}`;
      const entry = entries.get(key);
      if (!entry) {
        misses += 1;
        return null;
      }
      hits += 1;
      // LRU：命中的条目移到末尾。
      entries.delete(key);
      entries.set(key, entry);
      return entry.snapshot;
    },

    /**
     * @param {unknown} request
     * @param {string} revision
     * @param {any} snapshot
     * @param {number} [expectedGeneration]
     */
    set(request, revision, snapshot, expectedGeneration = undefined) {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) {
        return snapshot;
      }
      const timestamp = now();
      purgeExpired(timestamp);
      const key = `${revision}\u0000${stableStringify(request ?? {})}`;
      entries.delete(key);
      entries.set(key, { snapshot, storedAt: timestamp });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return snapshot;
    },

    invalidate() {
      generation += 1;
      entries.clear();
    },

    stats() {
      return {
        size: entries.size,
        hits,
        misses,
        generation,
      };
    },
  };
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  GRAPH_INVALIDATING_COMMANDS,
  computeGraphRevision,
  createGraphSnapshotCache,
  stableStringify,
  wrapGraphInvalidatingCommands,
};
