import { useSyncExternalStore } from 'react';

import {
  getAppSettingsSecretsSnapshot,
  getAppSettingsSnapshot,
  subscribeAppSettings,
  type NormalizedAppSettingsSnapshot,
} from './appSettingsCache';
import type { ReaderSecrets } from '../../types/reader';

export function useAppSettingsSnapshot(): NormalizedAppSettingsSnapshot | null {
  return useSyncExternalStore(
    subscribeAppSettings,
    getAppSettingsSnapshot,
    getAppSettingsSnapshot,
  );
}

export function useAppSettingsSecretsSnapshot(): ReaderSecrets | null {
  return useSyncExternalStore(
    subscribeAppSettings,
    getAppSettingsSecretsSnapshot,
    getAppSettingsSecretsSnapshot,
  );
}
