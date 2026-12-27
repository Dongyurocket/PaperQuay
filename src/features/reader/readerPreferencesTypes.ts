import type { ReactNode } from 'react';

import type {
  OpenAICompatibleModelListResult,
  OpenAICompatibleTestResult,
  QaModelPreset,
  RagStorageStats,
  ReaderSettings,
  ReaderSecrets,
} from '../../types/reader';
import type { LibrarySettings } from '../../types/library';
import type { RagBatchOptions } from './useReaderRagIndexActions';
import type { RagIndexOverview } from '../../services/ragIndexStatus';
import type {
  BatchProgressState,
  PreferencesSectionKey as SharedPreferencesSectionKey,
} from './readerShared';
import type { SettingsLocalizer } from '../../app/settings/settingsTypes';

export type PreferencesSectionKey = SharedPreferencesSectionKey | 'storage';

export type ReaderPreferencesLocalizer = SettingsLocalizer;

export type ReaderSettingsChangeHandler = <Key extends keyof ReaderSettings>(
  key: Key,
  value: ReaderSettings[Key],
) => void;

export interface ReaderPreferencesSectionDescriptor {
  key: PreferencesSectionKey;
  group?: string;
  title: string;
  description: string;
  icon: ReactNode;
}

export interface ReaderPreferencesWindowProps {
  open: boolean;
  onClose: () => void;
  preferredSection?: PreferencesSectionKey;
  settingsState: {
    settings: ReaderSettings;
    onSettingChange: ReaderSettingsChangeHandler;
    onRepairMineruCacheImages?: (() => void) | null;
    onSelectMineruCacheDir: () => void | Promise<void>;
    onSelectRemotePdfDownloadDir: () => void;
  };
  libraryContext: {
    librarySettings: LibrarySettings | null;
    zoteroLocalDataDir: string;
    openAlexApiKey?: string;
    onOpenAlexApiKeyChange?: (value: string) => void;
    zoteroApiKey: string;
    zoteroUserId: string;
    libraryLoading: boolean;
    onNativeLibrarySettingsChange: (patch: Partial<LibrarySettings>) => void;
    onSelectLibraryStorageDir: () => void | Promise<void>;
    onSelectTranslatedPdfStorageDir: () => void | Promise<void>;
    onZoteroLocalDataDirChange: (value: string) => void;
    onZoteroApiKeyChange: (value: string) => void;
    onZoteroUserIdChange: (value: string) => void;
    onDetectLocalZotero: () => void;
    onSelectLocalZoteroDir: () => void;
    onReloadLocalZotero: () => void;
    onImportLocalZotero: () => void;
    onEnrichAllLibraryMetadata: () => void;
  };
  modelSettings: {
    mineruApiToken: string;
    summaryApiKey: string;
    embeddingApiKey: string;
    rerankApiKey?: string;
    qaModelPresets: QaModelPreset[];
    onMineruApiTokenChange: (value: string) => void;
    onSummaryApiKeyChange: (value: string) => void;
    onEmbeddingApiKeyChange: (value: string) => void;
    onRerankApiKeyChange?: (value: string) => void;
    onListLlmModels: (preset: QaModelPreset) => Promise<OpenAICompatibleModelListResult>;
    onTestLlmConnection: (preset?: QaModelPreset) => Promise<OpenAICompatibleTestResult>;
    onQaModelPresetAdd: () => void;
    onQaModelPresetRemove: (presetId: string) => void;
    onQaModelPresetChange: (presetId: string, patch: Partial<QaModelPreset>) => void;
  };
  translationState: {
    retainPdfCredentials?: Pick<ReaderSecrets, 'retainPdfPaddleToken' | 'retainPdfMineruToken' | 'retainPdfTranslationApiKey'>;
    onRetainPdfCredentialChange?: (key: 'retainPdfPaddleToken' | 'retainPdfMineruToken' | 'retainPdfTranslationApiKey', value: string) => void;
    translationApiKey: string;
    translating?: boolean;
    translatedCount?: number;
    onTranslationApiKeyChange: (value: string) => void;
    onTranslate?: (() => void) | null;
    onCancelTranslate?: (() => void) | null;
    onClearTranslations?: (() => void) | null;
  };
  batchActions: {
    onBatchMineruParse: () => void;
    onBatchGenerateSummaries: () => void;
    onToggleBatchMineruPause: () => void;
    onCancelBatchMineru: () => void;
    onToggleBatchSummaryPause: () => void;
    onCancelBatchSummary: () => void;
    batchMineruRunning?: boolean;
    batchSummaryRunning?: boolean;
    batchMineruPaused?: boolean;
    batchSummaryPaused?: boolean;
    batchMineruProgress: BatchProgressState;
    batchSummaryProgress: BatchProgressState;
  };
  ragState: {
    ragIndexAvailable?: boolean;
    ragIndexOverview?: RagIndexOverview;
    ragIndexPaused?: boolean;
    ragIndexProgress?: BatchProgressState;
    ragIndexRunning?: boolean;
    ragCheckingParseUpdated?: boolean;
    ragStorageStats?: RagStorageStats | null;
    ragCompacting?: boolean;
    onBatchRagIndex?: (options?: RagBatchOptions) => void;
    onCheckParseUpdatedRagIndexes?: () => void;
    onToggleRagIndexPause?: () => void;
    onCancelRagIndex?: () => void;
    onCompactRagStorage?: () => void;
  };
}
