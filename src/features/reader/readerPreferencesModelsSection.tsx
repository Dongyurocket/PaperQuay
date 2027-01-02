import { Button, IconButton } from '../../ui/button';
import { Eye, EyeOff } from 'lucide-react';
import { confirmAction } from '../../ui/confirmHost';
import clsx from 'clsx';
import { ChevronDown, Plus, RefreshCw, Settings2, TestTube2, Trash2 } from 'lucide-react';
import { useState } from 'react';

import type {
  ModelReasoningEffort,
  ModelRuntimeConfig,
  ModelRuntimeRole,
  OpenAICompatibleApiMode,
  OpenAICompatibleModelListResult,
  OpenAICompatibleTestResult,
  QaModelPreset,
  ReaderSettings,
} from '../../types/reader';
import {
  getModelRuntimeConfig,
  MODEL_API_MODE_OPTIONS,
  MODEL_REASONING_OPTIONS,
  normalizeModelRuntimeConfig,
  normalizeModelTemperature,
  resolveModelPreset,
  createQaPreset,
} from './readerShared';
import { PresetNumberField } from './PresetNumberField';
import {
  SettingsField,
  SettingsGroup,
  SettingsInput,
  SettingsSelect,
} from '../../app/settings/settingsPrimitives';
import {
  DEFAULT_RAG_EMBEDDING_CONCURRENCY,
  MAX_RAG_EMBEDDING_CONCURRENCY,
  MIN_RAG_EMBEDDING_CONCURRENCY,
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_CONCURRENCY_MAX,
  OVERVIEW_CONCURRENCY_MIN,
  normalizeOverviewConcurrency,
  normalizeOverviewLowReasoning,
  normalizeRagEmbeddingConcurrency,
} from '../../shared/appSettingsContract.cjs';
import type {
  ReaderPreferencesLocalizer,
  ReaderSettingsChangeHandler,
} from './readerPreferencesTypes';

type ModelPresetSettingKey =
  | 'translationModelPresetId'
  | 'selectionTranslationModelPresetId'
  | 'summaryModelPresetId'
  | 'qaActivePresetId';

interface ModelRoleBinding {
  key: string;
  runtimeRole: ModelRuntimeRole;
  settingKey: ModelPresetSettingKey;
  title: string;
  description: string;
}

interface ReaderPreferencesModelsSectionProps {
  active: boolean;
  l: ReaderPreferencesLocalizer;
  uiLanguage: ReaderSettings['uiLanguage'];
  settings: ReaderSettings;
  qaModelPresets: QaModelPreset[];
  onSettingChange: ReaderSettingsChangeHandler;
  onListLlmModels: (preset: QaModelPreset) => Promise<OpenAICompatibleModelListResult>;
  onTestLlmConnection: (preset?: QaModelPreset) => Promise<OpenAICompatibleTestResult>;
  onQaModelPresetAdd: () => void;
  onQaModelPresetRemove: (presetId: string) => void;
  onQaModelPresetChange: (presetId: string, patch: Partial<QaModelPreset>) => void;
}

const OVERVIEW_CONCURRENCY_TIER_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32] as const;

function buildOverviewConcurrencyOptions(currentValue: number): number[] {
  const options = new Set<number>(OVERVIEW_CONCURRENCY_TIER_OPTIONS);
  if (
    Number.isInteger(currentValue) &&
    currentValue >= OVERVIEW_CONCURRENCY_MIN &&
    currentValue <= OVERVIEW_CONCURRENCY_MAX
  ) {
    options.add(currentValue);
  }
  return Array.from(options).sort((left, right) => left - right);
}

function buildModelRoleBindings(l: ReaderPreferencesLocalizer): ModelRoleBinding[] {
  return [
    {
      key: 'translation',
      runtimeRole: 'translation',
      settingKey: 'translationModelPresetId',
      title: l('文档翻译', 'Document Translation'),
      description: l(
        '用于整篇翻译、批量翻译与 MinerU 结构块翻译。',
        'Full translation, batch translation, and MinerU block translation.',
      ),
    },
    {
      key: 'selection-translation',
      runtimeRole: 'selectionTranslation',
      settingKey: 'selectionTranslationModelPresetId',
      title: l('划词翻译', 'Selection Translation'),
      description: l(
        '用于阅读器内选中文本的快速划词翻译。',
        'Quick translation for selected text in the reader.',
      ),
    },
    {
      key: 'summary',
      runtimeRole: 'summary',
      settingKey: 'summaryModelPresetId',
      title: l('论文概览', 'Paper Overview'),
      description: l(
        '用于论文概览、文库预览与批量概览生成。',
        'Paper overview, library preview overview, and batch overview generation.',
      ),
    },
    {
      key: 'qa',
      runtimeRole: 'qa',
      settingKey: 'qaActivePresetId',
      title: l('问答默认模型', 'Default QA Model'),
      description: l(
        '用于论文问答侧边助手的默认对话模型。',
        'Default model for the paper QA assistant.',
      ),
    },
  ];
}

function formatRuntimeConfig(
  l: ReaderPreferencesLocalizer,
  runtimeConfig: ModelRuntimeConfig,
): string {
  const temperatureLabel =
    typeof runtimeConfig.temperature === 'number'
      ? `Temp ${runtimeConfig.temperature}`
      : l('Temp 默认', 'Temp default');
  const reasoningLabel =
    runtimeConfig.reasoningEffort && runtimeConfig.reasoningEffort !== 'auto'
      ? `${l('推理', 'Reasoning')} ${runtimeConfig.reasoningEffort}`
      : l('推理自动', 'Reasoning auto');

  return `${temperatureLabel} · ${reasoningLabel}`;
}

export function ReaderPreferencesModelsSection({
  active,
  l,
  uiLanguage,
  settings,
  qaModelPresets,
  onSettingChange,
  onListLlmModels,
  onTestLlmConnection,
  onQaModelPresetAdd,
  onQaModelPresetRemove,
  onQaModelPresetChange,
}: ReaderPreferencesModelsSectionProps) {
  const [presetModelListLoadingMap, setPresetModelListLoadingMap] = useState<Record<string, boolean>>({});
  const [presetModelListResultMap, setPresetModelListResultMap] = useState<
    Record<string, OpenAICompatibleModelListResult | null>
  >({});
  const [presetModelListErrorMap, setPresetModelListErrorMap] = useState<Record<string, string>>({});
  const [presetTestLoadingMap, setPresetTestLoadingMap] = useState<Record<string, boolean>>({});
  const [presetTestResultMap, setPresetTestResultMap] = useState<
    Record<string, OpenAICompatibleTestResult | null>
  >({});
  const [expandedModelConfigKey, setExpandedModelConfigKey] = useState<string | null>(null);
  const [revealedPreset, setRevealedPreset] = useState<string | null>(null);
  const modelRoleBindings = buildModelRoleBindings(l);
  const overviewConcurrency = normalizeOverviewConcurrency(
    settings.overviewConcurrency ?? OVERVIEW_CONCURRENCY_DEFAULT,
  );
  const overviewConcurrencyOptions = buildOverviewConcurrencyOptions(overviewConcurrency);
  const overviewLowReasoning = normalizeOverviewLowReasoning(settings.overviewLowReasoning);

  const handleListModelPresetModels = async (preset: QaModelPreset) => {
    setPresetModelListLoadingMap((current) => ({
      ...current,
      [preset.id]: true,
    }));
    setPresetModelListErrorMap((current) => ({
      ...current,
      [preset.id]: '',
    }));

    try {
      const result = await onListLlmModels(preset);
      setPresetModelListResultMap((current) => ({
        ...current,
        [preset.id]: result,
      }));
    } catch (nextError) {
      setPresetModelListErrorMap((current) => ({
        ...current,
        [preset.id]:
          nextError instanceof Error
            ? nextError.message
            : l('读取模型列表失败', 'Failed to load the model list'),
      }));
    } finally {
      setPresetModelListLoadingMap((current) => ({
        ...current,
        [preset.id]: false,
      }));
    }
  };

  const handleTestModelPreset = async (preset: QaModelPreset) => {
    setPresetTestLoadingMap((current) => ({
      ...current,
      [preset.id]: true,
    }));
    setPresetTestResultMap((current) => ({
      ...current,
      [preset.id]: null,
    }));

    try {
      const result = await onTestLlmConnection(preset);
      setPresetTestResultMap((current) => ({
        ...current,
        [preset.id]: result,
      }));
    } catch (nextError) {
      setPresetTestResultMap((current) => ({
        ...current,
        [preset.id]: {
          ok: false,
          endpoint: preset.baseUrl.trim(),
          model: preset.model.trim(),
          latencyMs: 0,
          message: nextError instanceof Error ? nextError.message : l('模型测试失败', 'Model test failed'),
        },
      }));
    } finally {
      setPresetTestLoadingMap((current) => ({
        ...current,
        [preset.id]: false,
      }));
    }
  };

  const handleModelRuntimeConfigChange = (
    role: ModelRuntimeRole,
    patch: Partial<ModelRuntimeConfig>,
  ) => {
    const currentConfig = getModelRuntimeConfig(settings, role);

    onSettingChange('modelRuntimeConfigs', {
      ...settings.modelRuntimeConfigs,
      [role]: normalizeModelRuntimeConfig({
        ...currentConfig,
        ...patch,
      }),
    });
  };

  if (!active) {
    return null;
  }

  return (
    <>
      <SettingsField
        label={l('模型预设', 'Model Presets')}
        description={l(
          '维护文档翻译、论文概览与问答共用的 OpenAI 兼容模型配置。',
          'Maintain shared OpenAI-compatible model configurations for translation, overview, and QA.',
        )}
      >
        <div className="divide-y divide-[var(--pq-border-soft)]">
          {qaModelPresets.map((preset) => {
            const modelListResult = presetModelListResultMap[preset.id];
            const loadedModels = modelListResult?.models ?? [];
            const selectedModelInList = loadedModels.some((model) => model.id === preset.model);
            const modelListError = presetModelListErrorMap[preset.id];
            const isConfigured = Boolean(preset.baseUrl.trim() && preset.model.trim() && preset.apiKey.trim());

            return (
              <div
                key={preset.id}
                className="min-w-0 py-4 first:pt-0"
              >
                <div className="mb-3.5 flex flex-col gap-2.5 border-b border-[var(--pq-border-soft)] pb-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold text-[var(--pq-text)]">
                      {preset.label || preset.model || l('未命名预设', 'Unnamed Preset')}
                    </div>
                    {preset.model ? (
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--pq-text-faint)]">
                        {preset.model}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto sm:justify-end">
                    <Button
                      onClick={() => void handleListModelPresetModels(preset)}
                      disabled={!preset.baseUrl.trim() || Boolean(presetModelListLoadingMap[preset.id])}
                      title={l('读取模型列表', 'Load model list')}
                    >
                      <RefreshCw
                        className={clsx('h-3.5 w-3.5', presetModelListLoadingMap[preset.id] && 'animate-spin')}
                        strokeWidth={1.9}
                      />
                      <span>
                        {presetModelListLoadingMap[preset.id]
                          ? l('读取中', 'Loading')
                          : l('读取模型', 'Load Models')}
                      </span>
                    </Button>
                    <Button
                      onClick={() => void handleTestModelPreset(preset)}
                      disabled={!isConfigured || Boolean(presetTestLoadingMap[preset.id])}
                      title={l('测试模型连接', 'Test model connection')}
                    >
                      <TestTube2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                      <span>
                        {presetTestLoadingMap[preset.id]
                          ? l('测试中', 'Testing')
                          : l('测试', 'Test')}
                      </span>
                    </Button>
                    <button
                      type="button"
                      onClick={async () => {
                        if (await confirmAction({ title: l('删除模型预设', 'Delete model preset'), description: l(`将删除“${preset.label || preset.model}”及其保存的密钥。`, `Remove "${preset.label || preset.model}" and its saved key?`), danger: true, confirmLabel: l('删除', 'Delete') })) onQaModelPresetRemove(preset.id);
                      }}
                      disabled={qaModelPresets.length <= 1}
                      className="inline-flex items-center justify-center gap-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 text-xs font-medium text-[var(--pq-text-muted)] transition hover:border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-[var(--pq-border)] disabled:hover:bg-[var(--pq-surface-1)] disabled:hover:text-[var(--pq-text-muted)]"
                      title={l('删除模型预设', 'Delete model preset')}
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                      <span>{l('删除', 'Delete')}</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-3.5">
                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="block space-y-1.5">
                      <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                        {l('显示名称', 'Display Name')}
                      </span>
                      <SettingsInput
                        value={preset.label}
                        onChange={(event) =>
                          onQaModelPresetChange(preset.id, { label: event.target.value })
                        }
                        placeholder={l('例如：DeepSeek Chat', 'Example: DeepSeek Chat')}
                      />
                    </label>
                    <div className="space-y-1.5">
                      <label
                        htmlFor={`pq-model-preset-model-${preset.id}`}
                        className="block text-xs font-medium text-[var(--pq-text-muted)]"
                      >
                        {l('模型名称', 'Model Name')}
                      </label>
                      {loadedModels.length > 0 ? (
                        <SettingsSelect
                          aria-label={l('选择已读取的模型', 'Select a loaded model')}
                          value={selectedModelInList ? preset.model : ''}
                          onChange={(event) => {
                            if (event.target.value) {
                              onQaModelPresetChange(preset.id, { model: event.target.value });
                            }
                          }}
                        >
                          <option value="">
                            {preset.model && !selectedModelInList
                              ? l(`当前手动填写：${preset.model}`, `Manual value: ${preset.model}`)
                              : l('选择一个已读取的模型', 'Select a loaded model')}
                          </option>
                          {loadedModels.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.id}
                            </option>
                          ))}
                        </SettingsSelect>
                      ) : null}
                      <SettingsInput
                        id={`pq-model-preset-model-${preset.id}`}
                        value={preset.model}
                        onChange={(event) =>
                          onQaModelPresetChange(preset.id, { model: event.target.value })
                        }
                        placeholder="gpt-4o-mini / deepseek-chat / qwen-plus"
                      />
                    </div>
                    <label className="block space-y-1.5 md:col-span-2">
                      <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                        {l('接口地址', 'Endpoint')}
                      </span>
                      <SettingsInput
                        value={preset.baseUrl}
                        onChange={(event) =>
                          onQaModelPresetChange(preset.id, { baseUrl: event.target.value })
                        }
                        placeholder="https://api.openai.com"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                        {l('接口格式', 'API Format')}
                      </span>
                      <SettingsSelect
                        value={preset.apiMode}
                        onChange={(event) =>
                          onQaModelPresetChange(preset.id, {
                            apiMode: event.target.value as OpenAICompatibleApiMode,
                          })
                        }
                      >
                        {MODEL_API_MODE_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {l(option.labelZh, option.labelEn)}
                          </option>
                        ))}
                      </SettingsSelect>
                      <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                        {
                          MODEL_API_MODE_OPTIONS.find((option) => option.value === preset.apiMode)?.[
                            uiLanguage === 'en-US' ? 'descriptionEn' : 'descriptionZh'
                          ]
                        }
                      </span>
                    </label>
                    <div className="block space-y-1.5">
                      <label htmlFor={`pq-api-key-${preset.id}`} className="block text-xs font-medium text-[var(--pq-text-muted)]">API Key</label>
                      <div className="flex items-center gap-1">
                      <SettingsInput
                        id={`pq-api-key-${preset.id}`}
                        value={preset.apiKey}
                        onChange={(event) =>
                          onQaModelPresetChange(preset.id, { apiKey: event.target.value })
                        }
                        type={revealedPreset === preset.id ? 'text' : 'password'}
                        placeholder={l(
                          '输入该模型预设的 API Key',
                          'Enter the API key for this preset',
                        )}
                      />
                      <IconButton aria-label={revealedPreset === preset.id ? l('隐藏密钥', 'Hide key') : l('显示密钥', 'Show key')}
                        aria-pressed={revealedPreset === preset.id} onClick={() => setRevealedPreset(revealedPreset === preset.id ? null : preset.id)}>
                        {revealedPreset === preset.id ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </IconButton>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2.5 border-t border-[var(--pq-border-soft)] pt-3">
                    <div className="text-[11px] font-semibold tracking-[0.04em] text-[var(--pq-text-faint)]">
                      {l('上下文与能力', 'Context & Capabilities')}
                    </div>
                    <div className="grid gap-3 md:grid-cols-3">
                      <div className="space-y-1.5">
                        <label
                          htmlFor={`pq-model-preset-context-${preset.id}`}
                          className="block text-xs font-medium text-[var(--pq-text-muted)]"
                        >
                          {l('上下文窗口', 'Context Window')}
                        </label>
                        <PresetNumberField
                          id={`pq-model-preset-context-${preset.id}`}
                          value={preset.contextWindow}
                          resetKey={`${preset.id}:contextWindow`}
                          min={4096}
                          max={2000000}
                          step={1024}
                          placeholder="128000"
                          hint={l('4096–2,000,000，失焦或回车保存', '4096–2,000,000. Saved on blur or Enter.')}
                          adjustedLabel={(next) => l(`已调整为 ${next}`, `Adjusted to ${next}`)}
                          normalize={(next) => createQaPreset({ contextWindow: next }).contextWindow}
                          onCommit={(next) => onQaModelPresetChange(preset.id, { contextWindow: next })}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <div
                          id={`pq-model-preset-tools-label-${preset.id}`}
                          className="text-xs font-medium text-[var(--pq-text-muted)]"
                        >
                          {l('工具调用能力', 'Tool Calling')}
                        </div>
                        <SettingsSelect
                          id={`pq-model-preset-tools-${preset.id}`}
                          aria-labelledby={`pq-model-preset-tools-label-${preset.id}`}
                          value={preset.supportsTools ?? 'auto'}
                          onChange={(event) =>
                            onQaModelPresetChange(preset.id, {
                              supportsTools: event.target.value as QaModelPreset['supportsTools'],
                            })
                          }
                        >
                          <option value="auto">{l('自动', 'Auto')}</option>
                          <option value="on">{l('开启', 'On')}</option>
                          <option value="off">{l('关闭', 'Off')}</option>
                        </SettingsSelect>
                      </div>
                      <div className="space-y-1.5">
                        <label
                          htmlFor={`pq-model-preset-max-output-${preset.id}`}
                          className="block text-xs font-medium text-[var(--pq-text-muted)]"
                        >
                          {l('最大输出', 'Max Output Tokens')}
                        </label>
                        <PresetNumberField
                          id={`pq-model-preset-max-output-${preset.id}`}
                          value={preset.maxOutputTokens}
                          resetKey={`${preset.id}:maxOutputTokens`}
                          min={256}
                          max={200000}
                          step={256}
                          placeholder="8192"
                          hint={l('256–200,000，失焦或回车保存', '256–200,000. Saved on blur or Enter.')}
                          adjustedLabel={(next) => l(`已调整为 ${next}`, `Adjusted to ${next}`)}
                          normalize={(next) => createQaPreset({ maxOutputTokens: next }).maxOutputTokens}
                          onCommit={(next) => onQaModelPresetChange(preset.id, { maxOutputTokens: next })}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                          {l('视觉能力', 'Vision Capability')}
                        </div>
                        <label className="flex min-h-[38px] cursor-pointer items-center justify-between gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-[13px] text-[var(--pq-text)] transition hover:border-[var(--pq-border-strong)]">
                          <span>{l('支持图片输入', 'Supports image input')}</span>
                          <input
                            type="checkbox"
                            checked={preset.supportsVision === true}
                            onChange={(event) => onQaModelPresetChange(preset.id, { supportsVision: event.target.checked })}
                            className="h-4 w-4 accent-[var(--pq-accent)]"
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                </div>

                {!isConfigured ? (
                  <div className="mt-3 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]">
                    {l(
                      '测试或使用此预设前，请先填写接口地址、模型名称与 API Key。',
                      'Fill in the Base URL, model name, and API key before testing or using this preset.',
                    )}
                  </div>
                ) : null}

                {modelListResult ? (
                  <div className="mt-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-accent)]">
                    {l(
                      `已从 ${modelListResult.endpoint} 读取 ${loadedModels.length} 个模型。`,
                      `Loaded ${loadedModels.length} models from ${modelListResult.endpoint}.`,
                    )}
                  </div>
                ) : null}

                {modelListError ? (
                  <div className="mt-3 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-danger)]">
                    {modelListError}
                  </div>
                ) : null}

                {presetTestResultMap[preset.id] ? (
                  <div
                    className={clsx(
                      'mt-3 rounded-[var(--pq-radius-sm)] border px-3 py-2 text-xs leading-5',
                      presetTestResultMap[preset.id]?.ok
                        ? 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                        : 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]',
                    )}
                  >
                    <div className="font-medium">
                      {presetTestResultMap[preset.id]?.ok
                        ? l('连接成功', 'Connection Succeeded')
                        : l('连接失败', 'Connection Failed')}
                      {presetTestResultMap[preset.id]?.latencyMs
                        ? ` · ${presetTestResultMap[preset.id]!.latencyMs} ms`
                        : ''}
                    </div>
                    <div className="mt-1 break-all">
                      {l('端点', 'Endpoint')}:{' '}
                      {presetTestResultMap[preset.id]?.endpoint || l('不可用', 'Unavailable')}
                    </div>
                    <div className="mt-1 break-all">
                      {l('模型', 'Model')}:{' '}
                      {presetTestResultMap[preset.id]?.responseModel ||
                        presetTestResultMap[preset.id]?.model ||
                        l('不可用', 'Unavailable')}
                    </div>
                    <div className="mt-1 whitespace-pre-wrap">
                      {presetTestResultMap[preset.id]?.message}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}

          <button
            type="button"
            onClick={onQaModelPresetAdd}
            className="inline-flex items-center justify-center gap-2 rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border-strong)] bg-[var(--pq-surface-2)] px-3.5 py-2 text-xs font-medium text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border-strong)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>{l('新增模型预设', 'Add Model Preset')}</span>
          </button>
        </div>
      </SettingsField>

      <SettingsGroup
        title={l('功能角色绑定', 'Feature Role Binding')}
        description={l(
          '选择翻译、划词翻译、论文概览和问答的默认模型与运行时参数。',
          'Choose default presets and runtime parameters for translation, selection translation, overview, and QA.',
        )}
      >
        {modelRoleBindings.map((binding) => {
          const selectedPresetId = settings[binding.settingKey];
          const selectedPreset = resolveModelPreset(qaModelPresets, selectedPresetId);
          const runtimeConfig = getModelRuntimeConfig(settings, binding.runtimeRole);
          const expanded = expandedModelConfigKey === binding.key;

          return (
            <div key={binding.key} className="px-4 py-3.5">
              <div className="grid gap-3 lg:grid-cols-[minmax(160px,220px)_minmax(0,1fr)_auto] lg:items-center">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--pq-text)]">
                    {binding.title}
                  </div>
                  <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                    {binding.description}
                  </div>
                </div>
                <SettingsSelect
                  aria-label={binding.title}
                  value={selectedPresetId}
                  onChange={(event) => onSettingChange(binding.settingKey, event.target.value)}
                >
                  {qaModelPresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label || preset.model}
                    </option>
                  ))}
                </SettingsSelect>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedModelConfigKey(expanded ? null : binding.key)}
                  disabled={!selectedPreset}
                  className={clsx(
                    'pq-button px-3 py-2 text-xs',
                    expanded && 'border-[var(--pq-accent-border-strong)] text-[var(--pq-accent)]',
                  )}
                >
                  <Settings2 className="h-3.5 w-3.5" strokeWidth={1.8} />
                  <span>{l('参数', 'Params')}</span>
                  <ChevronDown
                    className={clsx('h-3.5 w-3.5 transition-transform duration-150', expanded && 'rotate-180')}
                    strokeWidth={1.8}
                  />
                </button>
              </div>
              <div className="mt-1.5 text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {selectedPreset
                  ? `${selectedPreset.label || selectedPreset.model} · ${formatRuntimeConfig(l, runtimeConfig)}`
                  : l('未选择模型预设', 'No model preset selected')}
              </div>

              {expanded && selectedPreset ? (
                <div className="mt-3 grid gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3.5 md:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor={`pq-model-role-temp-${binding.key}`}
                      className="block text-xs font-medium text-[var(--pq-text-muted)]"
                    >
                      {l('温度', 'Temperature')}
                    </label>
                    <PresetNumberField
                      id={`pq-model-role-temp-${binding.key}`}
                      value={runtimeConfig.temperature}
                      resetKey={`${binding.key}:temperature`}
                      min={0}
                      max={2}
                      step={0.05}
                      placeholder={l('默认', 'Default')}
                      hint={l(
                        '留空使用各功能默认值；翻译/概览建议 0.1–0.3。合法范围 0–2，失焦或回车保存。',
                        'Leave blank to use each feature default; 0.1–0.3 is recommended for translation/overview. Valid range 0–2. Saved on blur or Enter.',
                      )}
                      adjustedLabel={(next) => l(`已调整为 ${next}`, `Adjusted to ${next}`)}
                      normalize={normalizeModelTemperature}
                      onCommit={(next) => handleModelRuntimeConfigChange(binding.runtimeRole, {
                        temperature: next,
                      })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor={`pq-model-role-reasoning-${binding.key}`}
                      className="block text-xs font-medium text-[var(--pq-text-muted)]"
                    >
                      {l('思考强度（Reasoning Effort）', 'Reasoning Effort')}
                    </label>
                    <SettingsSelect
                      id={`pq-model-role-reasoning-${binding.key}`}
                      value={runtimeConfig.reasoningEffort ?? 'auto'}
                      onChange={(event) =>
                        handleModelRuntimeConfigChange(binding.runtimeRole, {
                          reasoningEffort: event.target.value as ModelReasoningEffort,
                        })
                      }
                    >
                      {MODEL_REASONING_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {l(option.labelZh, option.labelEn)}
                        </option>
                      ))}
                    </SettingsSelect>
                    <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                      {
                        MODEL_REASONING_OPTIONS.find(
                          (option) => option.value === (runtimeConfig.reasoningEffort ?? 'auto'),
                        )?.[uiLanguage === 'en-US' ? 'descriptionEn' : 'descriptionZh']
                      }
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </SettingsGroup>

      <SettingsGroup
        title={l('向量化与概览并发', 'Embedding & Overview Concurrency')}
        description={l(
          '调整本地向量索引与长文档章节概览的并发请求数；遇到 429 限流时会自动降速退避。',
          'Tune concurrent request limits for local RAG embedding and long-document chapter overview; HTTP 429 automatically throttles and backs off.',
        )}
      >
        <div className="px-4 py-3.5">
          <div className="grid gap-3 lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] lg:items-center">
            <div className="min-w-0">
              <label
                htmlFor="pq-rag-embedding-concurrency"
                className="block text-[13px] font-medium text-[var(--pq-text)]"
              >
                {l('Embedding 并发数', 'Embedding Concurrency')}
              </label>
              <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                {l(
                  '本地 RAG 建索引时并行发送的向量请求数（1–6，默认 3），与下方索引批大小协同生效。',
                  'Parallel embedding requests during local RAG indexing (1–6, default 3), paired with Index Batch Size below.',
                )}
              </div>
            </div>
            <SettingsSelect
              id="pq-rag-embedding-concurrency"
              name="ragEmbeddingConcurrency"
              aria-label={l('Embedding 并发数', 'Embedding Concurrency')}
              value={String(
                normalizeRagEmbeddingConcurrency(
                  settings.ragEmbeddingConcurrency ?? DEFAULT_RAG_EMBEDDING_CONCURRENCY,
                ),
              )}
              onChange={(event) =>
                onSettingChange(
                  'ragEmbeddingConcurrency',
                  normalizeRagEmbeddingConcurrency(Number(event.target.value)),
                )
              }
            >
              {Array.from(
                { length: MAX_RAG_EMBEDDING_CONCURRENCY - MIN_RAG_EMBEDDING_CONCURRENCY + 1 },
                (_, index) => MIN_RAG_EMBEDDING_CONCURRENCY + index,
              ).map((count) => (
                <option key={count} value={count}>
                  {count === 1
                    ? l('1（串行）', '1 (Serial)')
                    : count === DEFAULT_RAG_EMBEDDING_CONCURRENCY
                      ? l(`${count}（推荐）`, `${count} (Recommended)`)
                      : String(count)}
                </option>
              ))}
            </SettingsSelect>
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="grid gap-3 lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] lg:items-center">
            <div className="min-w-0">
              <label
                htmlFor="pq-overview-concurrency"
                className="block text-[13px] font-medium text-[var(--pq-text)]"
              >
                {l('长文档概览并发数', 'Document Overview Concurrency')}
              </label>
              <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                {l(
                  '生成长文档章节摘要时的最大并发节点数（1–32，默认 3）。',
                  'Maximum concurrent section summary calls when generating a long-document overview (1–32, default 3).',
                )}
              </div>
            </div>
            <SettingsSelect
              id="pq-overview-concurrency"
              name="overviewConcurrency"
              aria-label={l('长文档概览并发数', 'Document Overview Concurrency')}
              value={String(overviewConcurrency)}
              onChange={(event) =>
                onSettingChange(
                  'overviewConcurrency',
                  normalizeOverviewConcurrency(Number(event.target.value)),
                )
              }
            >
              {overviewConcurrencyOptions.map((count) => (
                <option key={count} value={count}>
                  {count === 1
                    ? l('1（串行）', '1 (Serial)')
                    : count === OVERVIEW_CONCURRENCY_DEFAULT
                      ? l(`${count}（推荐）`, `${count} (Recommended)`)
                      : String(count)}
                </option>
              ))}
            </SettingsSelect>
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="grid gap-3 lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] lg:items-center">
            <div className="min-w-0">
              <div
                id="pq-overview-low-reasoning-label"
                className="block text-[13px] font-medium text-[var(--pq-text)]"
              >
                {l('长文档概览低推理模式', 'Document Overview Low-Reasoning Mode')}
              </div>
              <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                {l(
                  '默认关闭；开启后在支持的推理模型上降低思考强度以缩短章节摘要耗时，不影响非推理模型网关。',
                  'Off by default; lowers reasoning effort on supported reasoning models to reduce section summary latency without altering non-reasoning gateways.',
                )}
              </div>
            </div>
            <label
              htmlFor="pq-overview-low-reasoning"
              className="flex min-h-[38px] cursor-pointer items-center justify-between gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-[13px] text-[var(--pq-text)] transition hover:border-[var(--pq-border-strong)]"
            >
              <span>
                {overviewLowReasoning
                  ? l('已开启低推理提速', 'Low-reasoning enabled')
                  : l('关闭（默认）', 'Off (Default)')}
              </span>
              <input
                id="pq-overview-low-reasoning"
                name="overviewLowReasoning"
                type="checkbox"
                aria-labelledby="pq-overview-low-reasoning-label"
                checked={overviewLowReasoning}
                onChange={(event) =>
                  onSettingChange(
                    'overviewLowReasoning',
                    normalizeOverviewLowReasoning(event.target.checked),
                  )
                }
                className="h-4 w-4 accent-[var(--pq-accent)]"
              />
            </label>
          </div>
        </div>
      </SettingsGroup>
    </>
  );
}
