import {
  getAppSettings,
  getAppSettingsSecrets,
  patchAppSettings,
  patchAppSettingsSecrets,
  type AppSettingsSnapshot,
  type LegacyAppSettingsPayload,
} from '../../services/appSettings.ts';
import {
  DEFAULT_SECRETS,
  NOTE_CITATION_STYLE_STORAGE_KEY,
  SECRETS_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  normalizePdfReadingAppearance,
  normalizeQaModelPresets,
  normalizeReaderSettings,
} from '../../features/reader/readerShared.ts';
import {
  AI_REPAIR_BATCH_SIZE_DEFAULT,
  AI_REPAIR_CONCURRENCY_DEFAULT,
  AI_REPAIR_CONCURRENCY_MAX,
  AI_REPAIR_CONCURRENCY_MIN,
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_LOW_REASONING_DEFAULT,
  normalizeAiRepairBatchSize,
  normalizeOverviewConcurrency,
  normalizeOverviewLowReasoning,
} from '../../shared/appSettingsContract.cjs';
import type { PdfReadingAppearance, ReaderSecrets, ReaderSettings } from '../../types/reader';

/**
 * 渲染层的只读设置缓存。
 *
 * 主进程文档是唯一写入者；这里保存最近一次读取的规范文档，并叠加尚未确认的
 * 本地 patch，供 React 同步读取。所有写入都经过 revision 校验的 patch，
 * 冲突时基于主进程返回的最新文档重放，而不是整对象覆盖。
 */
export interface NormalizedAppSettingsSnapshot extends Omit<AppSettingsSnapshot, 'settings'> {
  settings: ReaderSettings;
}

type Listener = () => void;

interface PendingSettingsPatch {
  id: number;
  patch: Partial<ReaderSettings>;
}

interface PendingSecretsPatch {
  id: number;
  patch: Partial<ReaderSecrets>;
}

let canonical: NormalizedAppSettingsSnapshot | null = null;
let canonicalSettingsKeys = new Set<string>();
let canonicalSecrets: ReaderSecrets | null = null;
let snapshot: NormalizedAppSettingsSnapshot | null = null;
let secretsSnapshot: ReaderSecrets | null = null;
let pendingSettings: PendingSettingsPatch[] = [];
let pendingSecrets: PendingSecretsPatch[] = [];
const pendingZoteroDirs = new Map<number, string>();
let nextPatchId = 1;
let writeQueue: Promise<unknown> = Promise.resolve();
const listeners = new Set<Listener>();
const unhydratedAiRepairFallback: Partial<AiRepairPreferences> = {};
let unhydratedAiRepairBatchSizeFallback: number | undefined;
let unhydratedOverviewConcurrencyFallback: number | undefined;
let unhydratedOverviewLowReasoningFallback: boolean | undefined;
let unhydratedPdfReadingAppearanceFallback: PdfReadingAppearance | null = null;

export const LEGACY_AI_REPAIR_PRESET_STORAGE_KEY = 'paperquay:ai-repair:preset-id';
export const LEGACY_AI_REPAIR_CONCURRENCY_STORAGE_KEY = 'paperquay:ai-repair:concurrency';
export const LEGACY_AI_REPAIR_LOW_REASONING_STORAGE_KEY = 'paperquay:ai-repair:low-reasoning';

export interface AiRepairPreferences {
  aiRepairPresetId: string;
  aiRepairConcurrency: number;
  aiRepairLowReasoning: boolean;
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 订阅者异常不应中断其它订阅者。
    }
  }
}

function normalizeSnapshot(document: AppSettingsSnapshot): NormalizedAppSettingsSnapshot {
  return {
    ...document,
    settings: normalizeReaderSettings(document.settings),
    zoteroLocalDataDir: String(document.zoteroLocalDataDir ?? '').trim(),
  };
}

function normalizeSecrets(value: Partial<ReaderSecrets> | null | undefined): ReaderSecrets {
  return {
    ...DEFAULT_SECRETS,
    ...(value ?? {}),
    retainPdfPaddleToken: value?.retainPdfPaddleToken ?? '',
    retainPdfMineruToken: value?.retainPdfMineruToken ?? '',
    retainPdfTranslationApiKey: value?.retainPdfTranslationApiKey ?? '',
    openAlexApiKey: value?.openAlexApiKey ?? '',
    rerankApiKey: value?.rerankApiKey ?? '',
    qaModelPresets: normalizeQaModelPresets(value?.qaModelPresets),
  };
}

function mergedPendingSettings(): Partial<ReaderSettings> {
  return pendingSettings.reduce<Partial<ReaderSettings>>(
    (merged, entry) => ({ ...merged, ...entry.patch }),
    {},
  );
}

function mergedPendingSecrets(): Partial<ReaderSecrets> {
  return pendingSecrets.reduce<Partial<ReaderSecrets>>(
    (merged, entry) => ({ ...merged, ...entry.patch }),
    {},
  );
}

function recompute(): void {
  if (!canonical) {
    snapshot = null;
  } else {
    snapshot = {
      ...canonical,
      settings: normalizeReaderSettings({
        ...canonical.settings,
        ...mergedPendingSettings(),
      }),
      zoteroLocalDataDir: pendingZoteroDirs.size > 0
        ? [...pendingZoteroDirs.values()][pendingZoteroDirs.size - 1]
        : canonical.zoteroLocalDataDir,
    };
  }

  if (!canonicalSecrets) {
    secretsSnapshot = null;
  } else {
    secretsSnapshot = normalizeSecrets({
      ...canonicalSecrets,
      ...mergedPendingSecrets(),
    });
  }
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => undefined);
  return next;
}

function applyCanonical(document: AppSettingsSnapshot): void {
  canonicalSettingsKeys = new Set(Object.keys(document.settings ?? {}));
  canonical = normalizeSnapshot(document);
  recompute();
  emit();
}

export function getAppSettingsSnapshot(): NormalizedAppSettingsSnapshot | null {
  return snapshot;
}

export function getAppSettingsSecretsSnapshot(): ReaderSecrets | null {
  return secretsSnapshot;
}

export function subscribeAppSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAppSettingsCache(): void {
  canonical = null;
  canonicalSettingsKeys = new Set();
  canonicalSecrets = null;
  snapshot = null;
  secretsSnapshot = null;
  pendingSettings = [];
  pendingSecrets = [];
  pendingZoteroDirs.clear();
  delete unhydratedAiRepairFallback.aiRepairPresetId;
  delete unhydratedAiRepairFallback.aiRepairConcurrency;
  delete unhydratedAiRepairFallback.aiRepairLowReasoning;
  unhydratedAiRepairBatchSizeFallback = undefined;
  unhydratedOverviewConcurrencyFallback = undefined;
  unhydratedOverviewLowReasoningFallback = undefined;
  unhydratedPdfReadingAppearanceFallback = null;
  nextPatchId = 1;
  writeQueue = Promise.resolve();
  listeners.clear();
}

/** 用主进程返回的文档与密钥预热缓存（hydration 迁移后避免重复 IPC）。 */
export function primeAppSettingsCache(
  document: AppSettingsSnapshot,
  secretDocument: Partial<ReaderSecrets> | null | undefined,
): NormalizedAppSettingsSnapshot {
  canonicalSettingsKeys = new Set(Object.keys(document.settings ?? {}));
  canonical = normalizeSnapshot(document);
  canonicalSecrets = normalizeSecrets(secretDocument);
  recompute();
  emit();
  return snapshot!;
}

export async function hydrateAppSettings(): Promise<NormalizedAppSettingsSnapshot> {
  const [document, secretDocument] = await Promise.all([
    getAppSettings(),
    getAppSettingsSecrets(),
  ]);
  return primeAppSettingsCache(document, secretDocument);
}

export interface SettingsPatchOutcome {
  ok: boolean;
  code?: string;
  snapshot: NormalizedAppSettingsSnapshot | null;
}

export interface SettingsPatchOptions {
  expectedRevision?: number;
  rebaseOnConflict?: boolean;
}

type FailedAppSettingsResult = {
  ok: false;
  code: string;
  message?: string;
  current: AppSettingsSnapshot;
};

function isFailedResult(result: { ok: boolean }): result is FailedAppSettingsResult {
  return result.ok === false;
}

function outcomeFromResult(
  result: { ok: boolean } | FailedAppSettingsResult,
  snapshotValue: NormalizedAppSettingsSnapshot | null,
): SettingsPatchOutcome {
  return {
    ok: result.ok,
    ...(isFailedResult(result) ? { code: result.code } : {}),
    snapshot: snapshotValue,
  };
}

async function runSettingsPatch(
  patch: Partial<ReaderSettings>,
  entryId: number,
  options: SettingsPatchOptions,
): Promise<SettingsPatchOutcome> {
  try {
    if (!canonical) {
      await hydrateAppSettings();
    }

    let result = await patchAppSettings(patch, {
      expectedRevision: options.expectedRevision ?? canonical?.revision,
    });

    if (
      isFailedResult(result) &&
      result.code === 'SETTINGS_CONFLICT' &&
      options.rebaseOnConflict !== false
    ) {
      applyCanonical(result.current);
      result = await patchAppSettings(patch, {
        expectedRevision: canonical?.revision,
      });
    }

    if (result.ok) {
      applyCanonical(result);
    } else if (isFailedResult(result)) {
      applyCanonical(result.current);
    }

    return outcomeFromResult(result, snapshot);
  } catch (error) {
    console.warn('[paperquay] Failed to persist app settings.', error);
    return { ok: false, code: 'SETTINGS_WRITE_FAILED', snapshot };
  } finally {
    pendingSettings = pendingSettings.filter((entry) => entry.id !== entryId);
    recompute();
    emit();
  }
}

export function patchAppSettingsAndSync(
  patch: Partial<ReaderSettings>,
  options: SettingsPatchOptions = {},
): Promise<SettingsPatchOutcome> {
  const entryId = nextPatchId++;
  pendingSettings.push({ id: entryId, patch: { ...patch } });
  recompute();
  emit();

  return enqueue(() => runSettingsPatch({ ...patch }, entryId, options));
}

async function runSecretsPatch(
  patch: Partial<ReaderSecrets>,
  entryId: number,
  options: SettingsPatchOptions,
): Promise<SettingsPatchOutcome> {
  try {
    if (!canonical || !canonicalSecrets) {
      await hydrateAppSettings();
    }

    let result = await patchAppSettingsSecrets(patch, {
      expectedRevision: options.expectedRevision ?? canonical?.revision,
    });

    if (
      isFailedResult(result) &&
      result.code === 'SETTINGS_CONFLICT' &&
      options.rebaseOnConflict !== false
    ) {
      applyCanonical(result.current);
      result = await patchAppSettingsSecrets(patch, {
        expectedRevision: canonical?.revision,
      });
    }

    if (result.ok) {
      canonicalSecrets = normalizeSecrets({
        ...(canonicalSecrets ?? {}),
        ...patch,
      });
      applyCanonical(result);
    } else if (isFailedResult(result)) {
      applyCanonical(result.current);
    }

    return outcomeFromResult(result, snapshot);
  } catch (error) {
    console.warn('[paperquay] Failed to persist app secrets.', error);
    return { ok: false, code: 'SETTINGS_WRITE_FAILED', snapshot };
  } finally {
    pendingSecrets = pendingSecrets.filter((entry) => entry.id !== entryId);
    recompute();
    emit();
  }
}

export function patchAppSettingsSecretsAndSync(
  patch: Partial<ReaderSecrets>,
  options: SettingsPatchOptions = {},
): Promise<SettingsPatchOutcome> {
  const entryId = nextPatchId++;
  pendingSecrets.push({ id: entryId, patch: { ...patch } });
  recompute();
  emit();

  return enqueue(() => runSecretsPatch({ ...patch }, entryId, options));
}

export function patchZoteroLocalDataDirAndSync(
  value: string,
  options: SettingsPatchOptions = {},
): Promise<SettingsPatchOutcome> {
  const normalized = value.trim();
  const entryId = nextPatchId++;
  pendingZoteroDirs.set(entryId, normalized);
  recompute();
  emit();

  return enqueue(async () => {
    try {
      if (!canonical) {
        await hydrateAppSettings();
      }

      let result = await patchAppSettings({}, {
        zoteroLocalDataDir: normalized,
        expectedRevision: options.expectedRevision ?? canonical?.revision,
      });

      if (
        isFailedResult(result) &&
        result.code === 'SETTINGS_CONFLICT' &&
        options.rebaseOnConflict !== false
      ) {
        applyCanonical(result.current);
        result = await patchAppSettings({}, {
          zoteroLocalDataDir: normalized,
          expectedRevision: canonical?.revision,
        });
      }

      if (result.ok) {
        applyCanonical(result);
      } else if (isFailedResult(result)) {
        applyCanonical(result.current);
      }

      return outcomeFromResult(result, snapshot);
    } catch (error) {
      console.warn('[paperquay] Failed to persist the Zotero data directory.', error);
      return { ok: false, code: 'SETTINGS_WRITE_FAILED', snapshot };
    } finally {
      pendingZoteroDirs.delete(entryId);
      recompute();
      emit();
    }
  });
}

function readLegacyLocalStorageItem(key: string): string | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function removeLegacyLocalStorageItem(key: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted/quota storage cleanup errors.
  }
}

function hasExplicitSettingKey(key: keyof ReaderSettings): boolean {
  if (canonicalSettingsKeys.has(key)) {
    return true;
  }
  return pendingSettings.some((entry) => Object.prototype.hasOwnProperty.call(entry.patch, key));
}

function clampAiRepairConcurrencyPref(
  value: number,
  fallback = AI_REPAIR_CONCURRENCY_DEFAULT,
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(AI_REPAIR_CONCURRENCY_MAX, Math.max(AI_REPAIR_CONCURRENCY_MIN, Math.trunc(value)));
}

/**
 * 读取 AI 视觉修复偏好：优先走 appSettingsCache，未显式落盘时回落读取旧 localStorage。
 */
export function getAiRepairPreferences(): AiRepairPreferences {
  const currentSettings = snapshot?.settings;
  const legacyPreset = readLegacyLocalStorageItem(LEGACY_AI_REPAIR_PRESET_STORAGE_KEY);
  const legacyConcurrency = readLegacyLocalStorageItem(LEGACY_AI_REPAIR_CONCURRENCY_STORAGE_KEY);
  const legacyLowReasoning = readLegacyLocalStorageItem(LEGACY_AI_REPAIR_LOW_REASONING_STORAGE_KEY);

  const aiRepairPresetId = hasExplicitSettingKey('aiRepairPresetId') && currentSettings
    ? currentSettings.aiRepairPresetId
    : unhydratedAiRepairFallback.aiRepairPresetId !== undefined
      ? unhydratedAiRepairFallback.aiRepairPresetId
      : (legacyPreset ?? currentSettings?.aiRepairPresetId ?? '').trim();

  const aiRepairConcurrency = hasExplicitSettingKey('aiRepairConcurrency') && currentSettings
    ? clampAiRepairConcurrencyPref(currentSettings.aiRepairConcurrency)
    : unhydratedAiRepairFallback.aiRepairConcurrency !== undefined
      ? clampAiRepairConcurrencyPref(unhydratedAiRepairFallback.aiRepairConcurrency)
      : legacyConcurrency !== null && legacyConcurrency.trim() !== ''
        ? clampAiRepairConcurrencyPref(Number(legacyConcurrency))
        : clampAiRepairConcurrencyPref(currentSettings?.aiRepairConcurrency ?? 3);

  const aiRepairLowReasoning = hasExplicitSettingKey('aiRepairLowReasoning') && currentSettings
    ? currentSettings.aiRepairLowReasoning === true
    : unhydratedAiRepairFallback.aiRepairLowReasoning !== undefined
      ? unhydratedAiRepairFallback.aiRepairLowReasoning
      : legacyLowReasoning !== null
        ? legacyLowReasoning === '1'
        : currentSettings?.aiRepairLowReasoning === true;

  return {
    aiRepairPresetId,
    aiRepairConcurrency,
    aiRepairLowReasoning,
  };
}

/**
 * 将 AI 视觉修复偏好写入单一 appSettings 存储，并清理对应的旧 localStorage 键。
 */
export function saveAiRepairPreferences(
  patch: Partial<AiRepairPreferences>,
): Promise<SettingsPatchOutcome> {
  const normalizedPatch: Partial<ReaderSettings> = {};
  if (patch.aiRepairPresetId !== undefined) {
    const nextPresetId = patch.aiRepairPresetId.trim();
    normalizedPatch.aiRepairPresetId = nextPresetId;
    unhydratedAiRepairFallback.aiRepairPresetId = nextPresetId;
    removeLegacyLocalStorageItem(LEGACY_AI_REPAIR_PRESET_STORAGE_KEY);
  }
  if (patch.aiRepairConcurrency !== undefined) {
    const nextConcurrency = clampAiRepairConcurrencyPref(patch.aiRepairConcurrency);
    normalizedPatch.aiRepairConcurrency = nextConcurrency;
    unhydratedAiRepairFallback.aiRepairConcurrency = nextConcurrency;
    removeLegacyLocalStorageItem(LEGACY_AI_REPAIR_CONCURRENCY_STORAGE_KEY);
  }
  if (patch.aiRepairLowReasoning !== undefined) {
    const nextLowReasoning = patch.aiRepairLowReasoning === true;
    normalizedPatch.aiRepairLowReasoning = nextLowReasoning;
    unhydratedAiRepairFallback.aiRepairLowReasoning = nextLowReasoning;
    removeLegacyLocalStorageItem(LEGACY_AI_REPAIR_LOW_REASONING_STORAGE_KEY);
  }

  if (Object.keys(normalizedPatch).length === 0) {
    return Promise.resolve({ ok: true, snapshot });
  }

  const hasBridge =
    canonical !== null ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { paperquay?: unknown }).paperquay));
  if (!hasBridge) {
    return Promise.resolve({ ok: true, snapshot });
  }

  return patchAppSettingsAndSync(normalizedPatch);
}

/**
 * 读取 AI 视觉修复每批块数量偏好（0 表示处理全部剩余块）。
 */
export function getAiRepairBatchSizePreference(): number {
  const currentSettings = snapshot?.settings;
  if (hasExplicitSettingKey('aiRepairBatchSize') && currentSettings) {
    return normalizeAiRepairBatchSize(currentSettings.aiRepairBatchSize);
  }
  if (unhydratedAiRepairBatchSizeFallback !== undefined) {
    return normalizeAiRepairBatchSize(unhydratedAiRepairBatchSizeFallback);
  }
  if (currentSettings && typeof currentSettings.aiRepairBatchSize === 'number') {
    return normalizeAiRepairBatchSize(currentSettings.aiRepairBatchSize);
  }
  return AI_REPAIR_BATCH_SIZE_DEFAULT;
}

/**
 * 持久化 AI 视觉修复每批块数量偏好（保留 0 = 全部）。
 */
export function saveAiRepairBatchSizePreference(
  batchSize: number,
): Promise<SettingsPatchOutcome> {
  const normalized = normalizeAiRepairBatchSize(batchSize);
  unhydratedAiRepairBatchSizeFallback = normalized;

  const hasBridge =
    canonical !== null ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { paperquay?: unknown }).paperquay));
  if (!hasBridge) {
    emit();
    return Promise.resolve({ ok: true, snapshot });
  }

  return patchAppSettingsAndSync({ aiRepairBatchSize: normalized });
}

/**
 * 读取长文档章节概览并发偏好（1..32，默认 3）。
 */
export function getOverviewConcurrencyPreference(): number {
  const currentSettings = snapshot?.settings;
  if (hasExplicitSettingKey('overviewConcurrency') && currentSettings) {
    return normalizeOverviewConcurrency(currentSettings.overviewConcurrency);
  }
  if (unhydratedOverviewConcurrencyFallback !== undefined) {
    return normalizeOverviewConcurrency(unhydratedOverviewConcurrencyFallback);
  }
  if (currentSettings && typeof currentSettings.overviewConcurrency === 'number') {
    return normalizeOverviewConcurrency(currentSettings.overviewConcurrency);
  }
  return OVERVIEW_CONCURRENCY_DEFAULT;
}

/**
 * 持久化长文档章节概览并发偏好（1..32，默认 3）。
 */
export function saveOverviewConcurrencyPreference(
  concurrency: number,
): Promise<SettingsPatchOutcome> {
  const normalized = normalizeOverviewConcurrency(concurrency);
  unhydratedOverviewConcurrencyFallback = normalized;

  const hasBridge =
    canonical !== null ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { paperquay?: unknown }).paperquay));
  if (!hasBridge) {
    emit();
    return Promise.resolve({ ok: true, snapshot });
  }

  return patchAppSettingsAndSync({ overviewConcurrency: normalized });
}

/**
 * 读取长文档章节概览低推理模式偏好（默认 false）。
 */
export function getOverviewLowReasoningPreference(): boolean {
  const currentSettings = snapshot?.settings;
  if (hasExplicitSettingKey('overviewLowReasoning') && currentSettings) {
    return normalizeOverviewLowReasoning(currentSettings.overviewLowReasoning);
  }
  if (unhydratedOverviewLowReasoningFallback !== undefined) {
    return normalizeOverviewLowReasoning(unhydratedOverviewLowReasoningFallback);
  }
  if (currentSettings && typeof currentSettings.overviewLowReasoning === 'boolean') {
    return normalizeOverviewLowReasoning(currentSettings.overviewLowReasoning);
  }
  return OVERVIEW_LOW_REASONING_DEFAULT;
}

/**
 * 持久化长文档章节概览低推理模式偏好（默认 false）。
 */
export function saveOverviewLowReasoningPreference(
  enabled: boolean,
): Promise<SettingsPatchOutcome> {
  const normalized = normalizeOverviewLowReasoning(enabled);
  unhydratedOverviewLowReasoningFallback = normalized;

  const hasBridge =
    canonical !== null ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { paperquay?: unknown }).paperquay));
  if (!hasBridge) {
    emit();
    return Promise.resolve({ ok: true, snapshot });
  }

  return patchAppSettingsAndSync({ overviewLowReasoning: normalized });
}

/**
 * 读取 PDF 阅读外观滤镜偏好（original | dim | sepia | dark-invert）。
 */
export function getPdfReadingAppearancePreference(): PdfReadingAppearance {
  if (snapshot) {
    return normalizePdfReadingAppearance(snapshot.settings.pdfReadingAppearance);
  }
  if (unhydratedPdfReadingAppearanceFallback) {
    return unhydratedPdfReadingAppearanceFallback;
  }
  return 'original';
}

/**
 * 持久化 PDF 阅读外观滤镜偏好至单一 appSettings 存储。
 */
export function savePdfReadingAppearancePreference(
  appearance: PdfReadingAppearance,
): Promise<SettingsPatchOutcome> {
  const normalized = normalizePdfReadingAppearance(appearance);
  unhydratedPdfReadingAppearanceFallback = normalized;

  const hasBridge =
    canonical !== null ||
    (typeof window !== 'undefined' &&
      Boolean((window as unknown as { paperquay?: unknown }).paperquay));
  if (!hasBridge) {
    emit();
    return Promise.resolve({ ok: true, snapshot });
  }

  return patchAppSettingsAndSync({ pdfReadingAppearance: normalized });
}

/** 读取旧 localStorage 快照；只在首次启动迁移时调用。 */
export function readLegacyAppSettingsStorage(): LegacyAppSettingsPayload {
  try {
    if (typeof window === 'undefined') return {};
    const settings = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    const secrets = window.localStorage.getItem(SECRETS_STORAGE_KEY);
    const noteCitationStyle = window.localStorage.getItem(NOTE_CITATION_STYLE_STORAGE_KEY);

    return {
      settings: settings ? JSON.parse(settings) : null,
      secrets: secrets ? JSON.parse(secrets) : null,
      noteCitationStyle,
    };
  } catch {
    return {};
  }
}

export function clearLegacyAppSettingsStorage(): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.removeItem(SETTINGS_STORAGE_KEY);
    window.localStorage.removeItem(SECRETS_STORAGE_KEY);
    window.localStorage.removeItem(NOTE_CITATION_STYLE_STORAGE_KEY);
    window.localStorage.removeItem(`${NOTE_CITATION_STYLE_STORAGE_KEY}:migrated`);
  } catch {
    // 清理失败不阻断启动；下一次启动会再迁移一次（幂等）。
  }
}
