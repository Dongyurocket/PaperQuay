import type { GraphPreferences } from './graphPreferences.ts';

export interface GraphPreferencePersistenceTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface GraphPreferencePersister {
  schedule(preferences: GraphPreferences): void;
  flush(): void;
  dispose(): void;
}

const DEFAULT_TIMERS: GraphPreferencePersistenceTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createGraphPreferencePersister(
  save: (preferences: GraphPreferences) => void,
  delayMs = 280,
  timers: GraphPreferencePersistenceTimers = DEFAULT_TIMERS,
): GraphPreferencePersister {
  let pending: GraphPreferences | null = null;
  let timer: unknown = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (pending === null) {
      return;
    }
    const next = pending;
    pending = null;
    save(next);
  };

  return {
    schedule(preferences) {
      if (disposed) {
        return;
      }
      pending = preferences;
      clearTimer();
      timer = timers.setTimeout(() => {
        timer = null;
        if (pending === null) {
          return;
        }
        const next = pending;
        pending = null;
        save(next);
      }, Math.max(0, delayMs));
    },
    flush,
    dispose() {
      if (disposed) {
        return;
      }
      clearTimer();
      disposed = true;
      if (pending === null) {
        return;
      }
      const next = pending;
      pending = null;
      save(next);
    },
  };
}
