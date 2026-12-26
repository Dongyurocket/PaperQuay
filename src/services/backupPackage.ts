import { invoke } from '../platform/electron/core';
import { listen } from '../platform/electron/event';
import type {
  BackupDeleteOldDataResult,
  BackupExportEstimate,
  BackupExportOptions as BaseExportOptions,
  BackupExportResult,
  BackupImportInspectResult,
  BackupImportStageResult,
  BackupImportTargets,
  BackupProgress,
  BackupRendererState,
  BackupRollbackResult,
  BackupStatus,
} from '../types/backupPackage';

export interface BackupExportOptions extends BaseExportOptions {
  includeMineruText?: boolean;
  includeMineruImages?: boolean;
}

export interface BackupImportOptions {
  skipRag?: boolean;
  skipMineruImages?: boolean;
}

export const BACKUP_PROGRESS_EVENT = 'paperquay://backup-progress';
export const MAX_RENDERER_STATE_CODE_UNITS = 4_000_000;
export const GRAPH_POSITIONS_KEY_PREFIX = 'paperquay-graph-positions-';
export const LEGACY_GRAPH_POSITION_KEYS = [
  'paperquay-graph-positions-v1',
  'paperquay-graph-positions-v2',
] as const;

export function isTransientGraphPositionKey(key: string): boolean {
  return key.startsWith(GRAPH_POSITIONS_KEY_PREFIX);
}

export function filterBackupRendererState(state: BackupRendererState): BackupRendererState {
  return Object.fromEntries(
    Object.entries(state).filter(([key]) => !isTransientGraphPositionKey(key)),
  );
}

export function cleanupLegacyGraphPositionKeys(
  storage?: Pick<Storage, 'removeItem'> | null,
): void {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return;
  try {
    for (const key of LEGACY_GRAPH_POSITION_KEYS) {
      target.removeItem(key);
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function purgeStaleGraphPositionKeys(
  storage?: Pick<Storage, 'length' | 'key' | 'removeItem'> | null,
): string[] {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return [];
  const removed: string[] = [];
  try {
    const keys: string[] = [];
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (key !== null) keys.push(key);
    }
    for (const key of keys) {
      if (isTransientGraphPositionKey(key)) {
        target.removeItem(key);
        removed.push(key);
      }
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return removed;
}

function toErrorMessage(error: unknown, fallback: string, secret?: string): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : fallback;

  return secret ? message.split(secret).join('[redacted]') : message || fallback;
}

function throwSafe(error: unknown, fallback: string, secret?: string): never {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const safeError = new Error(toErrorMessage(error, fallback, secret));
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) Object.assign(safeError, { code });
  throw safeError;
}

export function captureRendererState(): BackupRendererState {
  if (typeof window === 'undefined' || !window.localStorage) {
    throw new Error('Browser storage is not available');
  }

  cleanupLegacyGraphPositionKeys(window.localStorage);

  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key !== null && !isTransientGraphPositionKey(key)) keys.push(key);
  }

  return Object.fromEntries(
    keys.map((key) => [key, window.localStorage.getItem(key) ?? '']),
  );
}

export function rendererStateCodeUnits(state: BackupRendererState): number {
  return Object.entries(state).reduce(
    (total, [key, value]) => total + key.length + value.length,
    0,
  );
}

export function assertRendererStateWithinLimit(state: BackupRendererState): void {
  const codeUnits = rendererStateCodeUnits(state);
  if (codeUnits > MAX_RENDERER_STATE_CODE_UNITS) {
    throw new Error(
      `Browser state is ${codeUnits.toLocaleString()} UTF-16 code units; the limit is ${MAX_RENDERER_STATE_CODE_UNITS.toLocaleString()}.`,
    );
  }
}

export async function selectBackupDestination(): Promise<string | null> {
  try {
    return await invoke<string | null>('backup_select_destination');
  } catch (error) {
    throwSafe(error, 'Failed to select a backup destination');
  }
}

export async function selectBackupPackage(): Promise<string | null> {
  try {
    return await invoke<string | null>('backup_select_package');
  } catch (error) {
    throwSafe(error, 'Failed to select a backup package');
  }
}

export async function selectBackupLibraryDirectory(): Promise<string | null> {
  try {
    return await invoke<string | null>('backup_select_library_dir');
  } catch (error) {
    throwSafe(error, 'Failed to select the library directory');
  }
}

export async function selectBackupVaultDirectory(): Promise<string | null> {
  try {
    return await invoke<string | null>('backup_select_vault_dir');
  } catch (error) {
    throwSafe(error, 'Failed to select the notes vault directory');
  }
}

export async function estimateBackup(
  options: BackupExportOptions,
  rendererState: BackupRendererState,
): Promise<BackupExportEstimate> {
  try {
    const filteredState = filterBackupRendererState(rendererState);
    return await invoke<BackupExportEstimate>('backup_export_estimate', { options, rendererState: filteredState });
  } catch (error) {
    throwSafe(error, 'Failed to estimate the backup size');
  }
}

export async function startBackupExport(input: {
  destinationPath: string;
  password: string;
  options: BackupExportOptions;
  rendererState: BackupRendererState;
}): Promise<BackupExportResult> {
  try {
    return await invoke<BackupExportResult>('backup_export_start', {
      ...input,
      rendererState: filterBackupRendererState(input.rendererState),
    });
  } catch (error) {
    throwSafe(error, 'Backup export failed', input.password);
  }
}

export async function cancelBackupTask(): Promise<{ cancelled: boolean }> {
  try {
    return await invoke<{ cancelled: boolean }>('backup_export_cancel');
  } catch (error) {
    throwSafe(error, 'Failed to cancel the backup task');
  }
}

export async function inspectBackupPackage(
  packagePath: string,
  password: string,
): Promise<BackupImportInspectResult> {
  try {
    return await invoke<BackupImportInspectResult>('backup_import_inspect', { packagePath, password });
  } catch (error) {
    throwSafe(error, 'Password is incorrect or the backup package is damaged', password);
  }
}

export async function stageBackupImport(input: {
  packagePath: string;
  password: string;
  targets: BackupImportTargets;
  options?: BackupImportOptions;
  currentRendererState: BackupRendererState;
}): Promise<BackupImportStageResult> {
  try {
    const result = await invoke<BackupImportStageResult>('backup_import_stage', {
      ...input,
      currentRendererState: filterBackupRendererState(input.currentRendererState),
    });
    purgeStaleGraphPositionKeys();
    return result;
  } catch (error) {
    throwSafe(error, 'Failed to stage the backup import', input.password);
  }
}

export async function getBackupStatus(): Promise<BackupStatus> {
  try {
    cleanupLegacyGraphPositionKeys();
    const status = await invoke<BackupStatus>('backup_get_status');
    if (status?.lastRestore && status.lastRestore.result === 'success') {
      purgeStaleGraphPositionKeys();
    }
    return status;
  } catch (error) {
    throwSafe(error, 'Failed to read backup status');
  }
}

export async function deleteBackupOldData(path: string): Promise<BackupDeleteOldDataResult> {
  try {
    return await invoke<BackupDeleteOldDataResult>('backup_delete_old_data', { path });
  } catch (error) {
    throwSafe(error, 'Failed to delete old backup data');
  }
}

export async function prepareBackupRollback(oldDataDir: string): Promise<BackupRollbackResult> {
  try {
    return await invoke<BackupRollbackResult>('backup_rollback_prepare', { oldDataDir });
  } catch (error) {
    throwSafe(error, 'Failed to prepare rollback');
  }
}

export async function openBackupDestinationFolder(path: string): Promise<void> {
  try {
    await invoke<{ ok: boolean }>('backup_open_path', { path });
  } catch (error) {
    throwSafe(error, 'Failed to open the backup folder');
  }
}

export async function listenBackupProgress(
  handler: (progress: BackupProgress) => void,
): Promise<() => void> {
  return listen<BackupProgress>(BACKUP_PROGRESS_EVENT, ({ payload }) => {
    if (payload) handler(payload);
  });
}
