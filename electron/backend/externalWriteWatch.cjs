const fs = require('node:fs');
const {
  MARKER_FILE,
  WRITE_SCOPES,
  externalWriteRevisions,
  readExternalWriteMarker,
} = require('./externalWriteMarker.cjs');

/**
 * 监听外部写入标记并广播变化。
 *
 * 监听数据目录而不是标记文件本身：标记是 SQLite 库，提交时同时可能改动主文件和
 * journal/WAL 边车文件。目录 watch 配合文件名前缀过滤即可，且数据库 WAL 等噪声
 * 事件不会触发广播。
 */
const DEFAULT_DEBOUNCE_MS = 80;
const DEFAULT_READ_TIMEOUT_MS = 250;
const DEFAULT_UNKNOWN_RETRY_MS = 250;
const MAX_UNKNOWN_RETRIES = 5;

function createExternalWriteWatcher({
  dataDir,
  onChange,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  unknownRetryMs = DEFAULT_UNKNOWN_RETRY_MS,
  readMarker = readExternalWriteMarker,
  watchDir = fs.watch,
}) {
  let watcher = null;
  let retryTimer = null;
  let debounceTimer = null;
  let unknownRetryTimer = null;
  let unknownRetryCount = 0;
  let closed = false;

  const effectiveDebounceMs = Number.isFinite(Number(debounceMs)) && Number(debounceMs) >= 0
    ? Math.floor(Number(debounceMs))
    : DEFAULT_DEBOUNCE_MS;
  const effectiveReadTimeoutMs = Number.isFinite(Number(readTimeoutMs)) && Number(readTimeoutMs) >= 0
    ? Math.floor(Number(readTimeoutMs))
    : DEFAULT_READ_TIMEOUT_MS;
  const effectiveUnknownRetryMs = Number.isFinite(Number(unknownRetryMs)) && Number(unknownRetryMs) >= 0
    ? Math.floor(Number(unknownRetryMs))
    : DEFAULT_UNKNOWN_RETRY_MS;

  const initialMarker = readMarker(dataDir, { timeoutMs: effectiveReadTimeoutMs });
  let lastRevisions = initialMarker?.status === 'unknown'
    ? externalWriteRevisions(null)
    : externalWriteRevisions(initialMarker?.state);

  const scheduleUnknownRetry = () => {
    if (closed || unknownRetryTimer || unknownRetryCount >= MAX_UNKNOWN_RETRIES) return;
    unknownRetryCount += 1;
    unknownRetryTimer = setTimeout(() => {
      unknownRetryTimer = null;
      check();
    }, effectiveUnknownRetryMs);
    unknownRetryTimer.unref?.();
  };

  const check = () => {
    if (closed) return;
    const marker = readMarker(dataDir, { timeoutMs: effectiveReadTimeoutMs });
    // Transient SQLITE_BUSY / unreadable marker must NEVER reset lastRevisions to 0
    // (which would trigger an invalidation storm on the next successful read).
    if (!marker || marker.status === 'unknown') {
      scheduleUnknownRetry();
      return;
    }
    unknownRetryCount = 0;
    if (unknownRetryTimer) {
      clearTimeout(unknownRetryTimer);
      unknownRetryTimer = null;
    }
    const next = externalWriteRevisions(marker.state);
    for (const scope of WRITE_SCOPES) {
      if (next[scope] !== lastRevisions[scope]) {
        const payload = {
          scope,
          revision: next[scope],
          previousRevision: lastRevisions[scope],
          at: Date.now(),
        };
        lastRevisions = { ...lastRevisions, [scope]: next[scope] };
        try {
          onChange?.(payload);
        } catch (error) {
          console.error('[PaperQuay] external write notification failed:', error);
        }
      } else {
        lastRevisions[scope] = next[scope];
      }
    }
  };

  const scheduleCheck = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      check();
    }, effectiveDebounceMs);
    debounceTimer.unref?.();
  };

  const attach = () => {
    if (closed || watcher) return;
    try {
      watcher = watchDir(dataDir, { persistent: false }, (_eventType, filename) => {
        // Some OS backends omit filename on burst directory events; schedule a debounced check instead of dropping it.
        if (!filename) {
          scheduleCheck();
          return;
        }
        const name = String(filename);
        // 主库提交与 -journal/-wal/-shm 边车事件都要检查，避免漏掉一次刷新。
        if (name === MARKER_FILE || name.startsWith(`${MARKER_FILE}-`)) {
          scheduleCheck();
        }
      });
      watcher.on?.('error', () => {
        detach();
        scheduleRetry();
      });
    } catch {
      scheduleRetry();
    }
  };

  const scheduleRetry = () => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attach();
    }, 2000);
    retryTimer.unref?.();
  };

  const detach = () => {
    if (!watcher) return;
    try {
      watcher.close();
    } catch {}
    watcher = null;
  };

  fs.mkdirSync(dataDir, { recursive: true });
  attach();

  return {
    check,
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      if (unknownRetryTimer) clearTimeout(unknownRetryTimer);
      unknownRetryTimer = null;
      detach();
    },
  };
}

module.exports = { createExternalWriteWatcher };
