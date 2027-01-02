import type { AppDefaultPaths } from '../../services/desktop';
import type {
  ModelReasoningEffort,
  ModelRuntimeConfig,
  ModelRuntimeRole,
  MineruModelVersion,
  OpenAICompatibleApiMode,
  PaperSummary,
  PdfReadingAppearance,
  PositionedMineruBlock,
  QaModelPreset,
  QaQuickPromptTemplate,
  RagSourceMode,
  ReaderConfigFile,
  ReaderSecrets,
  ReaderSettings,
  RerankProvider,
  SummarySourceMode,
  TranslationMap,
  TranslationSourceHashes,
  UiLanguage,
  WorkspaceItem,
} from '../../types/reader';
import type { LiteraturePaper, LiteraturePaperTaskState } from '../../types/library';
import type { MineruParseQualitySummary } from './parseQuality';
import { isSideBySideTranslatedAttachment, resolveAttachmentPdfPath, resolvePaperPdfAttachment, resolvePaperTranslatedPdfAttachment } from '../../utils/libraryPaper.ts';
import { getFileNameFromPath } from '../../utils/text.ts';
import { validateCustomResearchSkillsList } from '../../shared/qaResearchSkills.cjs';
import {
  AI_REPAIR_BATCH_SIZE_DEFAULT,
  AI_REPAIR_CONCURRENCY_DEFAULT,
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_LOW_REASONING_DEFAULT,
  normalizeAiRepairBatchSize,
  normalizeAiRepairConcurrency,
  normalizeOverviewConcurrency,
  normalizeOverviewLowReasoning,
} from '../../shared/appSettingsContract.cjs';

declare module '../../types/reader' {
  interface ReaderSettings {
    aiRepairBatchSize?: number;
    overviewConcurrency?: number;
    overviewLowReasoning?: boolean;
  }
}

export const SETTINGS_STORAGE_KEY = 'paper-reader-settings-v3';
export const SECRETS_STORAGE_KEY = 'paper-reader-secrets-v1';
export const NOTE_CITATION_STYLE_STORAGE_KEY = 'paperquay:note-citation-style:v1';
export const CONFIG_WRITE_DEBOUNCE_MS = 350;

export type PreferencesSectionKey =
  | 'general'
  | 'library'
  | 'reading'
  | 'mineru'
  | 'backup'
  | 'translation'
  | 'models'
  | 'embedding'
  | 'summaryQa'
  | 'mcp'
  | 'updates';

export const DEFAULT_QA_PRESET_ID = 'default';
export const READER_CONFIG_VERSION = 1;

export const RERANK_PROVIDERS: readonly RerankProvider[] = [
  'siliconflow',
  'dashscope',
  'cohere',
  'jina',
  'custom',
] as const;

export const DEFAULT_RERANK_TOP_N = 8;
export const MIN_RERANK_TOP_N = 1;
export const MAX_RERANK_TOP_N = 30;

export interface RerankProviderPreset {
  value: RerankProvider;
  labelZh: string;
  labelEn: string;
  defaultBaseUrl: string;
  defaultModel: string;
  baseUrlPlaceholder: string;
  modelPlaceholder: string;
  descriptionZh: string;
  descriptionEn: string;
}

export const RERANK_PROVIDER_PRESETS: Record<RerankProvider, RerankProviderPreset> = {
  siliconflow: {
    value: 'siliconflow',
    labelZh: 'SiliconFlow (Qwen3-Reranker)',
    labelEn: 'SiliconFlow (Qwen3-Reranker)',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
    defaultModel: 'Qwen/Qwen3-Reranker-4B',
    baseUrlPlaceholder: 'https://api.siliconflow.cn/v1/rerank',
    modelPlaceholder: 'Qwen/Qwen3-Reranker-4B',
    descriptionZh: '硅基流动 /v1/rerank，推荐 Qwen/Qwen3-Reranker-4B 或 Qwen/Qwen3-Reranker-8B。',
    descriptionEn: 'SiliconFlow /v1/rerank; Qwen/Qwen3-Reranker-4B or Qwen/Qwen3-Reranker-8B recommended.',
  },
  dashscope: {
    value: 'dashscope',
    labelZh: 'DashScope (qwen3-rerank)',
    labelEn: 'DashScope (qwen3-rerank)',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
    defaultModel: 'qwen3-rerank',
    baseUrlPlaceholder: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
    modelPlaceholder: 'qwen3-rerank',
    descriptionZh: '阿里云百炼文本重排接口，兼容原生 text-rerank 与 /compatible-api/v1/reranks。',
    descriptionEn: 'Alibaba DashScope text rerank endpoint (supports native text-rerank and /compatible-api/v1/reranks).',
  },
  cohere: {
    value: 'cohere',
    labelZh: 'Cohere v2',
    labelEn: 'Cohere v2',
    defaultBaseUrl: 'https://api.cohere.com/v2/rerank',
    defaultModel: 'rerank-v3.5',
    baseUrlPlaceholder: 'https://api.cohere.com/v2/rerank',
    modelPlaceholder: 'rerank-v3.5',
    descriptionZh: 'Cohere Rerank v2 标准接口（如 rerank-v3.5 / rerank-multilingual-v3.0）。',
    descriptionEn: 'Cohere Rerank v2 API (e.g. rerank-v3.5 / rerank-multilingual-v3.0).',
  },
  jina: {
    value: 'jina',
    labelZh: 'Jina',
    labelEn: 'Jina',
    defaultBaseUrl: 'https://api.jina.ai/v1/rerank',
    defaultModel: 'jina-reranker-v2-base-multilingual',
    baseUrlPlaceholder: 'https://api.jina.ai/v1/rerank',
    modelPlaceholder: 'jina-reranker-v2-base-multilingual',
    descriptionZh: 'Jina Reranker v1 接口，支持多语言学术检索重排。',
    descriptionEn: 'Jina Reranker v1 API with multilingual academic retrieval support.',
  },
  custom: {
    value: 'custom',
    labelZh: '自定义 / 本地兼容',
    labelEn: 'Custom / Local Compatible',
    defaultBaseUrl: '',
    defaultModel: '',
    baseUrlPlaceholder: 'http://127.0.0.1:8000/v1/rerank',
    modelPlaceholder: 'Qwen/Qwen3-Reranker-4B',
    descriptionZh: '兼容 OpenAI / Cohere /rerank 协议的自建或本地代理端点（如 vLLM、Xinference、Ollama 代理）。',
    descriptionEn: 'Self-hosted or local OpenAI/Cohere-compatible /rerank endpoint (e.g. vLLM, Xinference, or Ollama proxy).',
  },
};

export function buildRerankProviderOptions(locale: UiLanguage): Array<{
  value: RerankProvider;
  label: string;
  description: string;
}> {
  return RERANK_PROVIDERS.map((provider) => {
    const preset = RERANK_PROVIDER_PRESETS[provider];
    return {
      value: preset.value,
      label: pickLocaleText(locale, preset.labelZh, preset.labelEn),
      description: pickLocaleText(locale, preset.descriptionZh, preset.descriptionEn),
    };
  });
}

export function pickLocaleText<T>(locale: UiLanguage, zh: T, en: T): T {
  return locale === 'en-US' ? en : zh;
}

export function buildMineruLanguageOptions(locale: UiLanguage) {
  return [
    { value: 'auto', label: pickLocaleText(locale, '自动检测（结合 PDF 首页文本）', 'Auto Detect (PDF Page 1)') },
    { value: 'ch', label: pickLocaleText(locale, '中英混合 (ch)', 'Chinese & English (ch)') },
    { value: 'en', label: pickLocaleText(locale, '英文 (en)', 'English (en)') },
    { value: 'japan', label: pickLocaleText(locale, '日文 (japan)', 'Japanese (japan)') },
    { value: 'korean', label: pickLocaleText(locale, '韩文 (korean)', 'Korean (korean)') },
    { value: 'french', label: pickLocaleText(locale, '法文 (french)', 'French (french)') },
    { value: 'german', label: pickLocaleText(locale, '德文 (german)', 'German (german)') },
    { value: 'latin', label: pickLocaleText(locale, '拉丁语系 (latin)', 'Latin Script (latin)') },
  ];
}

export function buildLanguageOptions(locale: UiLanguage) {
  return [
    { value: 'auto', label: pickLocaleText(locale, '自动识别', 'Auto Detect') },
    { value: 'English', label: 'English' },
    { value: 'Chinese', label: pickLocaleText(locale, '中文', 'Chinese') },
    { value: 'Japanese', label: pickLocaleText(locale, '日语', 'Japanese') },
    { value: 'Korean', label: pickLocaleText(locale, '韩语', 'Korean') },
    { value: 'French', label: pickLocaleText(locale, '法语', 'French') },
    { value: 'German', label: 'Deutsch' },
    { value: 'Spanish', label: pickLocaleText(locale, '西班牙语', 'Spanish') },
  ];
}

export function resolveLanguageLabel(locale: UiLanguage, value: string): string {
  return buildLanguageOptions(locale).find((language) => language.value === value)?.label ?? value;
}

export function buildSummaryLanguageOptions(locale: UiLanguage) {
  return [
    { value: 'follow-ui', label: pickLocaleText(locale, '跟随界面语言', 'Follow UI Language') },
    { value: 'Chinese', label: pickLocaleText(locale, '中文', 'Chinese') },
    { value: 'English', label: 'English' },
    { value: 'Japanese', label: pickLocaleText(locale, '日语', 'Japanese') },
    { value: 'Korean', label: pickLocaleText(locale, '韩语', 'Korean') },
    { value: 'French', label: pickLocaleText(locale, '法语', 'French') },
    { value: 'German', label: 'Deutsch' },
    { value: 'Spanish', label: pickLocaleText(locale, '西班牙语', 'Spanish') },
  ];
}

export function buildSummarySourceOptions(locale: UiLanguage): Array<{
  value: SummarySourceMode;
  label: string;
  description: string;
}> {
  return [
    {
      value: 'mineru-markdown',
      label: 'MinerU Markdown',
      description: pickLocaleText(
        locale,
        '优先读取 full.md 作为主要输入，若不存在则回退到块级文本。',
        'Prefer reading full.md as the primary input, and fall back to block text if it is unavailable.',
      ),
    },
    {
      value: 'pdf-text',
      label: pickLocaleText(locale, 'PDF 文本', 'PDF Text'),
      description: pickLocaleText(
        locale,
        '使用 pdf.js 提取 PDF 全文，适合没有 MinerU Markdown 的场景。',
        'Use pdf.js to extract full PDF text, suitable when MinerU Markdown is unavailable.',
      ),
    },
  ];
}

export function buildQaSourceOptions(locale: UiLanguage): Array<{
  value: ReaderSettings['qaSourceMode'];
  label: string;
  description: string;
}> {
  return [
    {
      value: 'mineru-markdown',
      label: 'MinerU Markdown',
      description: pickLocaleText(
        locale,
        '优先使用 MinerU 结构化内容中的 Markdown 作为问答上下文。',
        'Prefer MinerU Markdown content as the QA context.',
      ),
    },
    {
      value: 'pdf-text',
      label: pickLocaleText(locale, 'PDF 文本', 'PDF Text'),
      description: pickLocaleText(
        locale,
        '使用 pdf.js 提取 PDF 全文作为问答上下文。',
        'Use full PDF text extracted by pdf.js as the QA context.',
      ),
    },
  ];
}

export function buildRagSourceOptions(locale: UiLanguage): Array<{
  value: RagSourceMode;
  label: string;
  description: string;
}> {
  return [
    {
      value: 'mineru-preferred',
      label: pickLocaleText(locale, '智能优先（推荐）', 'Smart Single Source (Recommended)'),
      description: pickLocaleText(
        locale,
        '默认推荐：已解析论文仅索引 MinerU Markdown 并在就绪后回收被替代的 PDF 文本索引，未解析论文自动回落 PDF 文本。',
        'Recommended default: indexes MinerU Markdown for parsed papers and reclaims superseded PDF text, falling back to PDF text for unparsed papers.',
      ),
    },
    {
      value: 'mineru-markdown',
      label: 'MinerU Markdown',
      description: pickLocaleText(
        locale,
        '仅为 MinerU Markdown / 结构化文本建立本地索引并检索。',
        'Build and query the local index from MinerU Markdown or structured block text only.',
      ),
    },
    {
      value: 'pdf-text',
      label: pickLocaleText(locale, 'PDF 文本', 'PDF Text'),
      description: pickLocaleText(
        locale,
        '仅使用 pdf.js 抽取的全文文本建立本地索引并检索。',
        'Build and query the local index from full PDF text extracted by pdf.js only.',
      ),
    },
    {
      value: 'hybrid',
      label: pickLocaleText(locale, '混合双源（高级可选）', 'Hybrid Dual-Source (Advanced Opt-in)'),
      description: pickLocaleText(
        locale,
        '高级选项：同时保留 MinerU Markdown 与 PDF 文本两份索引，会占用约双倍存储空间与 Embedding 额度。',
        'Advanced opt-in: keeps both MinerU Markdown and PDF text indexes simultaneously, using roughly double storage and embedding cost.',
      ),
    },
    {
      value: 'off',
      label: pickLocaleText(locale, '关闭', 'Off'),
      description: pickLocaleText(
        locale,
        '关闭本地检索增强，继续沿用现有整篇上下文回退逻辑。',
        'Disable local retrieval augmentation and keep the existing full-context fallback behavior.',
      ),
    },
  ];
}

export const DEFAULT_QA_QUICK_TEMPLATES: QaQuickPromptTemplate[] = [
  {
    id: 'builtin-methods',
    command: '/methods',
    label: '方法与技术路线',
    prompt: '请拆解这篇论文的核心方法、关键技术路线、核心假设与输入/输出流程，并结合文中证据标出对应位置。',
    builtin: true,
  },
  {
    id: 'builtin-limitations',
    command: '/limitations',
    label: '局限性与边界条件',
    prompt: '请梳理作者在文中显式讨论的局限性、适用边界与失效条件；同时区分“作者显式说明”与“实验/设定中可观察到的潜在约束”。',
    builtin: true,
  },
  {
    id: 'builtin-derive',
    command: '/derive',
    label: '公式推导与变量定义',
    prompt: '请逐步解释论文中的关键公式：列出每个符号的物理/数学含义、核心推导步骤、近似假设以及公式在整体方法中的作用。',
    builtin: true,
  },
  {
    id: 'builtin-compare',
    command: '/compare',
    label: '基线对比与消融结果',
    prompt: '请以表格形式总结本文方法与各基线模型在主要数据集和指标上的定量对比，以及关键消融实验带来的增益与结论。',
    builtin: true,
  },
  {
    id: 'builtin-critique',
    command: '/critique',
    label: '审稿人视角批判分析',
    prompt: '请以严谨审稿人的视角评估本文：分别列出最强的贡献证据、最脆弱的论证或实验缺口，以及值得在复现/后续研究中验证的问题。',
    builtin: true,
  },
];

export function normalizeQaQuickTemplates(value: unknown): QaQuickPromptTemplate[] {
  if (!Array.isArray(value)) {
    return DEFAULT_QA_QUICK_TEMPLATES.map((item) => ({ ...item }));
  }

  const seenCommands = new Set<string>();
  const normalized: QaQuickPromptTemplate[] = [];

  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Partial<QaQuickPromptTemplate>;
    const rawCommand = typeof record.command === 'string' ? record.command.trim() : '';
    const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : '';
    if (!rawCommand || !prompt) continue;
    const command = rawCommand.startsWith('/') ? rawCommand.replace(/\s+/g, '-') : `/${rawCommand.replace(/\s+/g, '-')}`;
    const commandKey = command.toLowerCase();
    if (seenCommands.has(commandKey)) continue;
    seenCommands.add(commandKey);
    normalized.push({
      id: typeof record.id === 'string' && record.id.trim()
        ? record.id.trim()
        : `tpl-${commandKey.slice(1)}-${normalized.length}`,
      command,
      label: typeof record.label === 'string' && record.label.trim() ? record.label.trim() : command.slice(1),
      prompt: prompt.slice(0, 2000),
      ...(record.builtin ? { builtin: true } : {}),
    });
  }

  return normalized;
}

export function resolveNoteDistillOutputLanguage(
  settings: Pick<ReaderSettings, 'noteDistillOutputLanguage' | 'uiLanguage'>,
): string {
  const configured = (settings.noteDistillOutputLanguage ?? '').trim();
  if (!configured || configured === 'follow-excerpt') {
    return 'follow-excerpt';
  }
  if (configured === 'follow-ui') {
    return settings.uiLanguage === 'en-US' ? 'English' : 'Simplified Chinese';
  }
  return configured;
}

export const DEFAULT_SETTINGS: ReaderSettings = {
  uiLanguage: 'zh-CN',
  autoLoadSiblingJson: false,
  autoMineruParse: false,
  autoGenerateSummary: false,
  localRagEnabled: true,
  localRagTopK: 6,
  qaQueryRewriteEnabled: true,
  qaRetrievalMode: 'single',
  qaMaxRounds: 4,
  ragSourceMode: 'mineru-preferred',
  ragVectorQuantization: 'float32',
  ragAutoIndexAfterParse: true,
  ragAutoRetryFailed: false,
  ragAutoRetryMaxAttempts: 2,
  ragAutoRetryIntervalMinutes: 30,
  libraryBatchConcurrency: 1,
  showLibraryReadingHeatmap: true,
  enablePdfReadingHeatmap: true,
  enableSelectionTranslation: true,
  highlightSelectionTranslation: true,
  enablePdfParagraphTranslationPopover: true,
  autoTranslateSelection: false,
  smoothScroll: true,
  compactReading: false,
  readerFontFamily: 'sans',
  pdfReadingAppearance: 'original',
  showBlockMeta: true,
  hidePageDecorationsInBlockView: false,
  softPageShadow: true,
  mineruApiBaseUrl: '',
  mineruModelVersion: 'vlm',
  mineruLanguage: 'auto',
  mineruOcrMode: 'auto',
  mineruCacheDir: '',
  remotePdfDownloadDir: '',
  translationBatchSize: 10,
  translationConcurrency: 1,
  translationRequestsPerMinute: 0,
  translationBaseUrl: 'https://api.openai.com',
  translationModel: 'gpt-4o-mini',
  summaryBaseUrl: 'https://api.openai.com',
  summaryModel: 'gpt-4o-mini',
  translationModelPresetId: 'default',
  selectionTranslationModelPresetId: 'default',
  summaryModelPresetId: 'default',
  reviewModelPresetId: 'default',
  embeddingBaseUrl: 'https://api.openai.com',
  embeddingModel: 'text-embedding-3-small',
  embeddingDimensions: null,
  embeddingRequestTimeoutSeconds: 180,
  embeddingBatchSize: 24,
  ragEmbeddingConcurrency: 3,
  rerankEnabled: false,
  rerankProvider: 'siliconflow',
  rerankBaseUrl: '',
  rerankModel: '',
  rerankLlmFallbackEnabled: false,
  rerankTopN: DEFAULT_RERANK_TOP_N,
  ragEmbeddingModelPresetId: 'default',
  modelRuntimeConfigs: {},
  summarySourceMode: 'mineru-markdown',
  summaryOutputLanguage: 'follow-ui',
  qaSourceMode: 'mineru-markdown',
  translationProvider: 'openai',
  selectionTranslationProvider: 'openai',
  translationSourceLanguage: 'English',
  translationTargetLanguage: 'Chinese',
  translationDisplayMode: 'translated',
  translationGlossary: '',
  translationStyleRules: '',
  qaAdditionalInstructions: '',
  summaryAdditionalInstructions: '',
  noteDistillOutputLanguage: 'follow-excerpt',
  qaQuickTemplates: DEFAULT_QA_QUICK_TEMPLATES.map((item) => ({ ...item })),
  qaCustomResearchSkills: [],
  qaActivePresetId: 'default',
  aiRepairPresetId: '',
  aiRepairConcurrency: AI_REPAIR_CONCURRENCY_DEFAULT,
  aiRepairBatchSize: AI_REPAIR_BATCH_SIZE_DEFAULT,
  aiRepairLowReasoning: false,
  overviewConcurrency: OVERVIEW_CONCURRENCY_DEFAULT,
  overviewLowReasoning: OVERVIEW_LOW_REASONING_DEFAULT,
  noteCitationStyle: 'gbt7714',
  notesVaultAutoSyncEnabled: false,
  notesVaultAutoSyncIntervalMinutes: 30,
  mcpAllowParallelWrite: false,
  mcpCustomSkillDirs: [],
};

export const DEFAULT_QA_PRESET: QaModelPreset = {
  id: DEFAULT_QA_PRESET_ID,
  label: 'gpt-4o-mini',
  baseUrl: 'https://api.openai.com',
  apiKey: '',
  model: 'gpt-4o-mini',
  apiMode: 'chat_completions',
  labelCustomized: false,
  supportsVision: false,
  supportsTools: 'auto',
};

export const DEFAULT_SECRETS: ReaderSecrets = {
  retainPdfPaddleToken: '',
  retainPdfMineruToken: '',
  retainPdfTranslationApiKey: '',
  openAlexApiKey: '',
  mineruApiToken: '',
  translationApiKey: '',
  summaryApiKey: '',
  embeddingApiKey: '',
  rerankApiKey: '',
  zoteroApiKey: '',
  zoteroUserId: '',
  qaModelPresets: [DEFAULT_QA_PRESET],
};

export const MODEL_REASONING_OPTIONS: Array<{
  value: ModelReasoningEffort;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
}> = [
  {
    value: 'auto',
    labelZh: '自动',
    labelEn: 'Auto',
    descriptionZh: '不额外发送 reasoning_effort，保持模型或服务商默认行为。',
    descriptionEn: 'Do not send reasoning_effort; keep the model or provider default.',
  },
  {
    value: 'low',
    labelZh: '低',
    labelEn: 'Low',
    descriptionZh: '更快、更省 token，适合翻译、整理和简单批处理。',
    descriptionEn: 'Faster and cheaper, suitable for translation, cleanup, and simple batch jobs.',
  },
  {
    value: 'medium',
    labelZh: '中',
    labelEn: 'Medium',
    descriptionZh: '平衡速度和复杂任务稳定性。',
    descriptionEn: 'Balances speed with stability for moderately complex tasks.',
  },
  {
    value: 'high',
    labelZh: '高',
    labelEn: 'High',
    descriptionZh: '更适合复杂推理和长上下文分析。',
    descriptionEn: 'Better for complex reasoning and long-context analysis.',
  },
  {
    value: 'xhigh',
    labelZh: '极高',
    labelEn: 'XHigh',
    descriptionZh: '用于最复杂的长上下文推理，速度和成本会更高。',
    descriptionEn: 'For the hardest long-context reasoning; slower and more expensive.',
  },
  {
    value: 'max',
    labelZh: '最高',
    labelEn: 'Max',
    descriptionZh: '向服务商请求最高推理档位；仅部分新模型支持，若调用报错请降回更低档位。',
    descriptionEn: 'Requests the provider\'s highest reasoning tier; only some newer models support it. Lower the tier if calls fail.',
  },
];

export const MODEL_API_MODE_OPTIONS: Array<{
  value: OpenAICompatibleApiMode;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
}> = [
  {
    value: 'chat_completions',
    labelZh: 'Chat Completions',
    labelEn: 'Chat Completions',
    descriptionZh: '使用 /v1/chat/completions，兼容多数 OpenAI-compatible 服务。',
    descriptionEn: 'Use /v1/chat/completions. Compatible with most OpenAI-compatible services.',
  },
  {
    value: 'responses',
    labelZh: 'Responses API',
    labelEn: 'Responses API',
    descriptionZh: '使用 /v1/responses，适合支持 OpenAI Responses API 的服务。',
    descriptionEn: 'Use /v1/responses for services that support the OpenAI Responses API.',
  },
];

export function normalizeModelTemperature(value: unknown): number | undefined {
  if (value === '' || value === null || value === undefined) {
    return undefined;
  }

  const parsed = typeof value === 'number' ? value : Number(value);

  if (!Number.isFinite(parsed)) {
    return undefined;
  }

  return Math.min(2, Math.max(0, Number(parsed.toFixed(2))));
}

export function normalizeModelReasoningEffort(value: unknown): ModelReasoningEffort {
  return MODEL_REASONING_OPTIONS.some((option) => option.value === value)
    ? (value as ModelReasoningEffort)
    : 'auto';
}

export function normalizeModelApiMode(value: unknown): OpenAICompatibleApiMode {
  return value === 'responses' ? 'responses' : 'chat_completions';
}

export function normalizeModelRuntimeConfig(value: unknown): ModelRuntimeConfig {
  if (!value || typeof value !== 'object') {
    return { reasoningEffort: 'auto' };
  }

  const config = value as Partial<ModelRuntimeConfig>;

  return {
    temperature: normalizeModelTemperature(config.temperature),
    reasoningEffort: normalizeModelReasoningEffort(config.reasoningEffort),
  };
}

export function normalizeModelRuntimeConfigs(
  value: unknown,
): Partial<Record<ModelRuntimeRole, ModelRuntimeConfig>> {
  const rawConfigs = value && typeof value === 'object'
    ? (value as Partial<Record<ModelRuntimeRole, unknown>>)
    : {};

  return {
    translation: normalizeModelRuntimeConfig(rawConfigs.translation),
    selectionTranslation: normalizeModelRuntimeConfig(rawConfigs.selectionTranslation),
    summary: normalizeModelRuntimeConfig(rawConfigs.summary),
    review: normalizeModelRuntimeConfig(rawConfigs.review),
    qa: normalizeModelRuntimeConfig(rawConfigs.qa),
  };
}

export function getModelRuntimeConfig(
  settings: ReaderSettings,
  role: ModelRuntimeRole,
): ModelRuntimeConfig {
  return normalizeModelRuntimeConfig(settings.modelRuntimeConfigs?.[role]);
}

export function createQaPreset(partial?: Partial<QaModelPreset>): QaModelPreset {
  const nextModel = partial?.model ?? DEFAULT_QA_PRESET.model;
  const explicitLabel = typeof partial?.label === 'string' ? partial.label : undefined;
  const labelCustomized =
    partial?.labelCustomized ??
    (explicitLabel !== undefined &&
      explicitLabel.trim() !== '' &&
      explicitLabel.trim() !== nextModel.trim());
  const nextLabel =
    explicitLabel !== undefined
      ? explicitLabel || (!labelCustomized ? nextModel : '')
      : partial?.id === DEFAULT_QA_PRESET_ID
        ? DEFAULT_QA_PRESET.label
        : labelCustomized
          ? ''
          : nextModel;

  return {
    id: partial?.id?.trim() || `preset-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    label: nextLabel,
    baseUrl: partial?.baseUrl ?? DEFAULT_QA_PRESET.baseUrl,
    apiKey: partial?.apiKey ?? '',
    model: nextModel,
    apiMode: normalizeModelApiMode(partial?.apiMode),
    labelCustomized,
    contextWindow:
      typeof partial?.contextWindow === 'number' && Number.isFinite(partial.contextWindow)
        ? Math.max(4096, Math.min(2_000_000, Math.trunc(partial.contextWindow)))
        : undefined,
    maxOutputTokens:
      typeof partial?.maxOutputTokens === 'number' && Number.isFinite(partial.maxOutputTokens)
        ? Math.max(256, Math.min(200_000, Math.trunc(partial.maxOutputTokens)))
        : undefined,
    ...(partial?.reasoningEffort &&
    MODEL_REASONING_OPTIONS.some((option) => option.value === partial.reasoningEffort)
      ? { reasoningEffort: partial.reasoningEffort }
      : {}),
    supportsVision: partial?.supportsVision === true,
    supportsTools:
      partial?.supportsTools === 'on' || partial?.supportsTools === 'off'
        ? partial.supportsTools
        : 'auto',
  };
}

/**
 * 归一化单个 QA 模型预设（含可选 maxOutputTokens，范围 256–200_000）。
 * 与 createQaPreset 同一实现；为测试与调用方提供语义化命名。
 */
export function normalizeQaModelPreset(partial?: Partial<QaModelPreset>): QaModelPreset {
  return createQaPreset(partial);
}

function getQaModelPresetKey(preset: QaModelPreset) {
  return `${preset.apiMode}::${preset.baseUrl.trim()}::${preset.model.trim()}::${preset.apiKey.trim()}`;
}

function getQaModelPresetScore(preset: QaModelPreset) {
  let score = 0;

  if (preset.baseUrl.trim()) {
    score += 1;
  }

  if (preset.model.trim()) {
    score += 1;
  }

  if (preset.apiKey.trim()) {
    score += 2;
  }

  if (preset.label.trim()) {
    score += 1;
  }

  if (preset.labelCustomized) {
    score += 1;
  }

  return score;
}

function isDefaultQaPresetPlaceholder(preset: QaModelPreset) {
  const normalizedLabel = preset.label.trim();

  return (
    !preset.apiKey.trim() &&
    preset.baseUrl.trim() === DEFAULT_QA_PRESET.baseUrl &&
    preset.model.trim() === DEFAULT_QA_PRESET.model &&
    (!preset.labelCustomized ||
      normalizedLabel === '' ||
      normalizedLabel === DEFAULT_QA_PRESET.label ||
      normalizedLabel === DEFAULT_QA_PRESET.model)
  );
}

export function normalizeQaModelPresets(presets: unknown): QaModelPreset[] {
  if (!Array.isArray(presets)) {
    return [DEFAULT_QA_PRESET];
  }

  const normalized = presets
    .filter((preset): preset is Partial<QaModelPreset> => Boolean(preset && typeof preset === 'object'))
    .map((preset) => createQaPreset(preset));

  return normalized.length > 0 ? dedupeQaModelPresets(normalized) : [DEFAULT_QA_PRESET];
}

export function dedupeQaModelPresets(presets: QaModelPreset[]): QaModelPreset[] {
  const bestById = new Map<string, QaModelPreset>();

  for (const preset of presets.map((item) => createQaPreset(item))) {
    const existing = bestById.get(preset.id);

    if (!existing || getQaModelPresetScore(preset) > getQaModelPresetScore(existing)) {
      bestById.set(preset.id, preset);
    }
  }

  const bestByKey = new Map<string, QaModelPreset>();

  for (const preset of bestById.values()) {
    const key = getQaModelPresetKey(preset);
    const existing = bestByKey.get(key);

    if (!existing || getQaModelPresetScore(preset) > getQaModelPresetScore(existing)) {
      bestByKey.set(key, preset);
    }
  }

  const normalized = Array.from(bestByKey.values());
  const filtered =
    normalized.length > 1
      ? normalized.filter((preset) => !isDefaultQaPresetPlaceholder(preset))
      : normalized;

  return filtered.length > 0 ? filtered.map((preset) => createQaPreset(preset)) : [DEFAULT_QA_PRESET];
}

export function buildLegacyModelPresets(
  settings: Partial<ReaderSettings>,
  secrets: Partial<ReaderSecrets>,
): QaModelPreset[] {
  const presets = normalizeQaModelPresets(secrets.qaModelPresets);
  const existingKeys = new Set(
    presets.map((preset) => `${preset.baseUrl.trim()}::${preset.model.trim()}::${preset.apiKey.trim()}`),
  );
  const extras: QaModelPreset[] = [];

  if (
    settings.translationBaseUrl?.trim() ||
    settings.translationModel?.trim() ||
    secrets.translationApiKey?.trim()
  ) {
    const legacyTranslationPreset = createQaPreset({
      id: 'legacy-translation',
      label: settings.translationModel?.trim() || 'Document Translation',
      model: settings.translationModel?.trim() || DEFAULT_QA_PRESET.model,
      baseUrl: settings.translationBaseUrl?.trim() || DEFAULT_QA_PRESET.baseUrl,
      apiKey: secrets.translationApiKey?.trim() || '',
    });
    const translationKey = `${legacyTranslationPreset.baseUrl.trim()}::${legacyTranslationPreset.model.trim()}::${legacyTranslationPreset.apiKey.trim()}`;

    if (!existingKeys.has(translationKey)) {
      extras.push(legacyTranslationPreset);
      existingKeys.add(translationKey);
    }
  }

  if (
    settings.summaryBaseUrl?.trim() ||
    settings.summaryModel?.trim() ||
    secrets.summaryApiKey?.trim()
  ) {
    const legacySummaryPreset = createQaPreset({
      id: 'legacy-summary',
      label: settings.summaryModel?.trim() || 'Paper Overview',
      model: settings.summaryModel?.trim() || DEFAULT_QA_PRESET.model,
      baseUrl: settings.summaryBaseUrl?.trim() || DEFAULT_QA_PRESET.baseUrl,
      apiKey: secrets.summaryApiKey?.trim() || '',
    });
    const summaryKey = `${legacySummaryPreset.baseUrl.trim()}::${legacySummaryPreset.model.trim()}::${legacySummaryPreset.apiKey.trim()}`;

    if (!existingKeys.has(summaryKey)) {
      extras.push(legacySummaryPreset);
    }
  }

  return dedupeQaModelPresets([...presets, ...extras]);
}

export function resolveModelPreset(
  presets: QaModelPreset[],
  presetId: string | undefined,
): QaModelPreset | null {
  return presets.find((preset) => preset.id === presetId) ?? presets[0] ?? null;
}

export interface LibraryPreviewState {
  summary: PaperSummary | null;
  loading: boolean;
  error: string;
  operation: LiteraturePaperTaskState | null;
  hasBlocks: boolean;
  blockCount: number;
  currentPdfName: string;
  currentJsonName: string;
  statusMessage: string;
  sourceKey: string;
}

export interface LibraryPreviewLoadResult {
  blocks: PositionedMineruBlock[];
  currentPdfName: string;
  currentJsonName: string;
  statusMessage: string;
  pdfPath?: string;
  /** 解析产物路径；用于按解析目录读取手动编辑（不展示在界面上）。 */
  jsonPath?: string;
  markdownText?: string;
}

export type LibraryPreviewOutcome = 'loaded' | 'generated' | 'skipped' | 'failed';

export interface SummaryCacheEnvelope {
  version: number;
  sourceKey: string;
  summarizedAt: string;
  summary: PaperSummary;
}

export interface TranslationCacheEnvelope {
  version: number;
  sourceLanguage: string;
  targetLanguage: string;
  translatedAt: string;
  translations: TranslationMap;
  /** v2：生成译文时使用的块级源文本指纹，用于重解析后的失效判断。 */
  sourceHashes?: TranslationSourceHashes;
}

export interface BatchProgressState {
  running: boolean;
  paused: boolean;
  cancelRequested: boolean;
  total: number;
  completed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  currentLabel: string;
  /** 尚未开始处理的队列项数量（终态恒为 0）。 */
  queued?: number;
  /** 当前正在执行的并发项数量（终态恒为 0）。 */
  inFlight?: number;
  /** 因取消或提前终止而未执行的项数量。 */
  cancelled?: number;
  /** 最近一次错误摘要（无错误时省略）。 */
  lastError?: string;
}

export interface NormalizedBatchProgressState extends BatchProgressState {
  queued: number;
  inFlight: number;
  cancelled: number;
}

export interface MineruCacheManifest {
  version: number;
  documentKey: string;
  title: string;
  pdfPath: string;
  savedAt: string;
  sourceKind: 'cloud' | 'manual-json' | 'sibling-json';
  batchId?: string;
  dataId?: string;
  fileName?: string;
  zipEntries?: string[];
  modelVersion?: MineruModelVersion;
  language?: string;
  usedOcr?: boolean;
  mineruBackend?: string;
  mineruOcrEnable?: boolean;
  mineruVersion?: string;
  qualitySummary?: MineruParseQualitySummary;
}

export const EMPTY_LIBRARY_PREVIEW_STATE: LibraryPreviewState = {
  summary: null,
  loading: false,
  error: '',
  operation: null,
  hasBlocks: false,
  blockCount: 0,
  currentPdfName: '',
  currentJsonName: '',
  statusMessage: '',
  sourceKey: '',
};

export const EMPTY_BATCH_PROGRESS: NormalizedBatchProgressState = {
  running: false,
  paused: false,
  cancelRequested: false,
  total: 0,
  completed: 0,
  succeeded: 0,
  skipped: 0,
  failed: 0,
  queued: 0,
  inFlight: 0,
  cancelled: 0,
  currentLabel: '',
};

function toNonNegativeProgressInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

/**
 * 归一化批量任务进度，确保：
 * - 运行态：`succeeded + skipped + failed + cancelled + inFlight + queued === total`
 * - 终态（`running === false`）：`inFlight === 0`、`queued === 0`，且
 *   `total === succeeded + skipped + failed + cancelled`。
 */
export function normalizeBatchProgress(
  state?: Partial<BatchProgressState> | null,
): NormalizedBatchProgressState {
  if (!state) {
    return { ...EMPTY_BATCH_PROGRESS };
  }

  const running = Boolean(state.running);
  const paused = running && Boolean(state.paused);
  const cancelRequested = Boolean(state.cancelRequested);
  const succeeded = toNonNegativeProgressInt(state.succeeded);
  const skipped = toNonNegativeProgressInt(state.skipped);
  const failed = toNonNegativeProgressInt(state.failed);
  const explicitCancelled =
    state.cancelled !== undefined ? toNonNegativeProgressInt(state.cancelled) : undefined;
  const processed = succeeded + skipped + failed;
  const rawTotal = toNonNegativeProgressInt(state.total);
  const total = Math.max(rawTotal, processed + (explicitCancelled ?? 0));
  const rawCompleted = toNonNegativeProgressInt(state.completed);
  const completed = Math.min(total, Math.max(rawCompleted, processed));
  const currentLabel = typeof state.currentLabel === 'string' ? state.currentLabel : '';
  const lastError =
    typeof state.lastError === 'string' && state.lastError.trim()
      ? state.lastError.trim()
      : undefined;

  if (!running) {
    const cancelled = Math.max(0, total - processed);
    return {
      running: false,
      paused: false,
      cancelRequested,
      total,
      completed,
      succeeded,
      skipped,
      failed,
      queued: 0,
      inFlight: 0,
      cancelled,
      currentLabel,
      ...(lastError ? { lastError } : {}),
    };
  }

  const cancelled = explicitCancelled ?? 0;
  const remaining = Math.max(0, total - processed - cancelled);
  const inFlight = Math.min(remaining, toNonNegativeProgressInt(state.inFlight));
  const queued = Math.max(0, remaining - inFlight);

  return {
    running: true,
    paused,
    cancelRequested,
    total,
    completed,
    succeeded,
    skipped,
    failed,
    queued,
    inFlight,
    cancelled,
    currentLabel,
    ...(lastError ? { lastError } : {}),
  };
}

export interface AutoParseAttemptKeyOptions {
  sourceRevision?: number | string | null;
  primaryAttachmentId?: string | null;
}

export function getAutoParseAttemptKey(
  item: Pick<
    WorkspaceItem,
    'workspaceId' | 'localPdfPath' | 'sourceRevision' | 'primaryAttachmentId'
  >,
  options?: AutoParseAttemptKeyOptions,
): string {
  const pdfPath = item.localPdfPath?.trim() ?? '';
  const rawRevision =
    options?.sourceRevision !== undefined ? options.sourceRevision : item.sourceRevision;
  const revision =
    rawRevision !== undefined && rawRevision !== null && String(rawRevision).trim() !== ''
      ? String(rawRevision).trim()
      : '';
  const rawAttachmentId =
    options?.primaryAttachmentId !== undefined
      ? options.primaryAttachmentId
      : item.primaryAttachmentId;
  const primaryAttachmentId =
    typeof rawAttachmentId === 'string' ? rawAttachmentId.trim() : '';

  return `${item.workspaceId}::${pdfPath}::${revision}::${primaryAttachmentId}`;
}

export function getAutoSummaryAttemptKey(
  item: WorkspaceItem,
  sourceMode: SummarySourceMode,
  outputLanguage: string,
  hasParse: boolean,
): string {
  return `${item.workspaceId}::${sourceMode}::${outputLanguage}::${item.localPdfPath?.trim() ?? ''}::${hasParse ? 'parsed' : 'unparsed'}`;
}

export function clampBatchConcurrency(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }

  return Math.min(8, Math.max(1, Math.trunc(value)));
}

function getPathSeparator(path: string): string {
  return path.includes('\\') ? '\\' : '/';
}

export function joinSystemPath(basePath: string, ...segments: string[]): string {
  const separator = getPathSeparator(basePath);
  const normalizedBase = basePath.replace(/[\\/]+$/, '');

  return [normalizedBase, ...segments.filter(Boolean)].join(separator);
}

export function buildLegacyConfigPath(executableDir: string): string {
  return joinSystemPath(executableDir, 'paperquay-data', 'paperquay.config.json');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function clampTranslationBatchSize(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.translationBatchSize;
  }

  return Math.min(50, Math.max(1, Math.trunc(value)));
}

function clampTranslationConcurrency(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.translationConcurrency;
  }

  return Math.min(8, Math.max(1, Math.trunc(value)));
}

function clampTranslationRequestsPerMinute(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.translationRequestsPerMinute;
  }

  return Math.min(600, Math.max(0, Math.trunc(value)));
}

function clampLocalRagTopK(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.localRagTopK;
  }

  return Math.min(12, Math.max(1, Math.trunc(value)));
}

function clampRagAutoRetryMaxAttempts(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.ragAutoRetryMaxAttempts;
  }

  return Math.min(5, Math.max(0, Math.trunc(value)));
}

function clampRagAutoRetryIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.ragAutoRetryIntervalMinutes;
  }

  return Math.min(240, Math.max(5, Math.trunc(value)));
}

function clampEmbeddingDimensions(value: number | null | undefined): number | null {
  if (value === null || value === undefined || value === 0) {
    return null;
  }

  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.embeddingDimensions;
  }

  return Math.min(4096, Math.max(1, Math.trunc(value)));
}

function clampEmbeddingRequestTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.embeddingRequestTimeoutSeconds;
  }

  return Math.min(600, Math.max(10, Math.trunc(value)));
}

function clampEmbeddingBatchSize(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.embeddingBatchSize;
  }

  return Math.min(128, Math.max(1, Math.trunc(value)));
}

function clampRagEmbeddingConcurrency(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.ragEmbeddingConcurrency;
  }

  return Math.min(6, Math.max(1, Math.trunc(value)));
}

export function normalizeRerankProvider(value: unknown): RerankProvider {
  if (typeof value !== 'string') {
    return DEFAULT_SETTINGS.rerankProvider;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === 'openai-compatible') {
    return 'custom';
  }

  return (RERANK_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as RerankProvider)
    : DEFAULT_SETTINGS.rerankProvider;
}

export function normalizeRerankTopN(value: unknown): number {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return DEFAULT_RERANK_TOP_N;
  }

  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_RERANK_TOP_N;
  }

  return Math.min(MAX_RERANK_TOP_N, Math.max(MIN_RERANK_TOP_N, Math.round(parsed)));
}

function normalizeRagSourceMode(value: unknown): RagSourceMode {
  return value === 'off' ||
    value === 'mineru-preferred' ||
    value === 'mineru-markdown' ||
    value === 'pdf-text' ||
    value === 'hybrid'
    ? value
    : DEFAULT_SETTINGS.ragSourceMode;
}

export function normalizePdfReadingAppearance(value: unknown): PdfReadingAppearance {
  return value === 'dim' || value === 'sepia' || value === 'dark-invert'
    ? value
    : 'original';
}

/**
 * 已退役的解析引擎字段（PaddleOCR-VL）。
 *
 * 旧配置可能仍带这些键；读取时忽略，写回前剥离，保证升级后的配置文件
 * 不再产生已退役字段，且重复执行无副作用。
 */
const RETIRED_READER_SETTING_KEYS = ['parseProvider', 'paddleOcrApiBaseUrl', 'agentModelPresetId'] as const;
const RETIRED_READER_SECRET_KEYS = ['paddleOcrApiToken'] as const;

export function stripRetiredReaderFields(
  settings: Partial<ReaderSettings> | ReaderSettings,
  secrets?: Partial<ReaderSecrets> | ReaderSecrets | null,
): void {
  for (const key of RETIRED_READER_SETTING_KEYS) {
    delete (settings as Record<string, unknown>)[key];
  }

  // 独立 Agent 的运行时角色配置一并移除；保留其它角色的温度/推理档位设置。
  const runtimeConfigs = (settings as Record<string, unknown>).modelRuntimeConfigs;
  if (runtimeConfigs && typeof runtimeConfigs === 'object') {
    delete (runtimeConfigs as Record<string, unknown>).agent;
  }

  if (!secrets) return;

  for (const key of RETIRED_READER_SECRET_KEYS) {
    delete (secrets as Record<string, unknown>)[key];
  }
}

export function normalizeReaderSettings(value?: Partial<ReaderSettings> | null): ReaderSettings {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(value ?? {}),
  };

  const normalized: ReaderSettings = {
    ...merged,
    uiLanguage: merged.uiLanguage === 'en-US' ? 'en-US' : 'zh-CN',
    localRagEnabled: merged.localRagEnabled !== false,
    localRagTopK: clampLocalRagTopK(merged.localRagTopK),
    qaQueryRewriteEnabled: merged.qaQueryRewriteEnabled !== false,
    qaRetrievalMode: merged.qaRetrievalMode === 'adaptive' ? 'adaptive' : 'single',
    qaMaxRounds: Number.isFinite(merged.qaMaxRounds)
      ? Math.min(6, Math.max(2, Math.trunc(merged.qaMaxRounds)))
      : DEFAULT_SETTINGS.qaMaxRounds,
    ragSourceMode: normalizeRagSourceMode(merged.ragSourceMode),
    ragVectorQuantization: merged.ragVectorQuantization === 'int8' ? 'int8' : 'float32',
    ragAutoIndexAfterParse: merged.ragAutoIndexAfterParse !== false,
    ragAutoRetryFailed: merged.ragAutoRetryFailed === true,
    ragAutoRetryMaxAttempts: clampRagAutoRetryMaxAttempts(merged.ragAutoRetryMaxAttempts),
    ragAutoRetryIntervalMinutes: clampRagAutoRetryIntervalMinutes(merged.ragAutoRetryIntervalMinutes),
    libraryBatchConcurrency: clampBatchConcurrency(merged.libraryBatchConcurrency),
    showLibraryReadingHeatmap: merged.showLibraryReadingHeatmap !== false,
    enablePdfReadingHeatmap: merged.enablePdfReadingHeatmap !== false,
    enableSelectionTranslation: merged.enableSelectionTranslation !== false,
    highlightSelectionTranslation: merged.highlightSelectionTranslation !== false,
    enablePdfParagraphTranslationPopover: merged.enablePdfParagraphTranslationPopover !== false,
    readerFontFamily: merged.readerFontFamily === 'serif' ? 'serif' : 'sans',
    pdfReadingAppearance: normalizePdfReadingAppearance(merged.pdfReadingAppearance),
    mineruApiBaseUrl: merged.mineruApiBaseUrl?.trim() ?? '',
    mineruModelVersion: merged.mineruModelVersion === 'pipeline' ? 'pipeline' : 'vlm',
    mineruLanguage:
      typeof merged.mineruLanguage === 'string' && merged.mineruLanguage.trim()
        ? merged.mineruLanguage.trim()
        : 'auto',
    mineruOcrMode: merged.mineruOcrMode === 'force' ? 'force' : 'auto',
    translationBatchSize: clampTranslationBatchSize(merged.translationBatchSize),
    translationConcurrency: clampTranslationConcurrency(merged.translationConcurrency),
    translationRequestsPerMinute: clampTranslationRequestsPerMinute(
      merged.translationRequestsPerMinute,
    ),
    embeddingBaseUrl: merged.embeddingBaseUrl?.trim() || DEFAULT_SETTINGS.embeddingBaseUrl,
    embeddingModel: merged.embeddingModel?.trim() || DEFAULT_SETTINGS.embeddingModel,
    embeddingDimensions: clampEmbeddingDimensions(merged.embeddingDimensions),
    embeddingRequestTimeoutSeconds: clampEmbeddingRequestTimeoutSeconds(
      merged.embeddingRequestTimeoutSeconds,
    ),
    embeddingBatchSize: clampEmbeddingBatchSize(merged.embeddingBatchSize),
    ragEmbeddingConcurrency: clampRagEmbeddingConcurrency(merged.ragEmbeddingConcurrency),
    rerankEnabled: merged.rerankEnabled === true,
    rerankProvider: normalizeRerankProvider(merged.rerankProvider),
    rerankBaseUrl: typeof merged.rerankBaseUrl === 'string' ? merged.rerankBaseUrl.trim() : '',
    rerankModel: typeof merged.rerankModel === 'string' ? merged.rerankModel.trim() : '',
    rerankLlmFallbackEnabled: merged.rerankLlmFallbackEnabled === true,
    rerankTopN: normalizeRerankTopN(merged.rerankTopN),
    modelRuntimeConfigs: normalizeModelRuntimeConfigs(merged.modelRuntimeConfigs),
    reviewModelPresetId:
      merged.reviewModelPresetId?.trim() ||
      merged.summaryModelPresetId?.trim() ||
      DEFAULT_SETTINGS.reviewModelPresetId,
    summaryOutputLanguage: merged.summaryOutputLanguage?.trim() || 'follow-ui',
    translationProvider:
      merged.translationProvider === 'microsoft-free' ? 'microsoft-free' : 'openai',
    selectionTranslationProvider:
      merged.selectionTranslationProvider === 'microsoft-free' ? 'microsoft-free' : 'openai',
    translationDisplayMode:
      merged.translationDisplayMode === 'original' || merged.translationDisplayMode === 'bilingual'
        ? merged.translationDisplayMode
        : 'translated',
    translationGlossary: typeof merged.translationGlossary === 'string' ? merged.translationGlossary.slice(0, 6000) : '',
    translationStyleRules: typeof merged.translationStyleRules === 'string' ? merged.translationStyleRules.slice(0, 2000) : '',
    qaAdditionalInstructions: typeof merged.qaAdditionalInstructions === 'string' ? merged.qaAdditionalInstructions.slice(0, 2000) : '',
    summaryAdditionalInstructions: typeof merged.summaryAdditionalInstructions === 'string' ? merged.summaryAdditionalInstructions.slice(0, 2000) : '',
    noteDistillOutputLanguage: typeof merged.noteDistillOutputLanguage === 'string' && merged.noteDistillOutputLanguage.trim()
      ? merged.noteDistillOutputLanguage.trim()
      : 'follow-excerpt',
    qaQuickTemplates: normalizeQaQuickTemplates(merged.qaQuickTemplates),
    qaCustomResearchSkills: validateCustomResearchSkillsList(
      merged.qaCustomResearchSkills,
      normalizeQaQuickTemplates(merged.qaQuickTemplates),
    ).skills as ReaderSettings['qaCustomResearchSkills'],
    aiRepairPresetId: typeof merged.aiRepairPresetId === 'string' ? merged.aiRepairPresetId.trim() : '',
    aiRepairConcurrency: normalizeAiRepairConcurrency(merged.aiRepairConcurrency),
    aiRepairBatchSize: normalizeAiRepairBatchSize(merged.aiRepairBatchSize),
    aiRepairLowReasoning: merged.aiRepairLowReasoning === true,
    overviewConcurrency: normalizeOverviewConcurrency(merged.overviewConcurrency),
    overviewLowReasoning: normalizeOverviewLowReasoning(merged.overviewLowReasoning),
    noteCitationStyle:
      merged.noteCitationStyle === 'apa7' || merged.noteCitationStyle === 'ieee'
        ? merged.noteCitationStyle
        : 'gbt7714',
    notesVaultAutoSyncEnabled: merged.notesVaultAutoSyncEnabled === true,
    notesVaultAutoSyncIntervalMinutes: Math.min(
      60,
      Math.max(15, Math.trunc(Number(merged.notesVaultAutoSyncIntervalMinutes)) || 30),
    ),
    mcpAllowParallelWrite: merged.mcpAllowParallelWrite === true,
    mcpCustomSkillDirs: Array.isArray(merged.mcpCustomSkillDirs)
      ? Array.from(
          new Set(
            merged.mcpCustomSkillDirs
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ).slice(0, 16)
      : [],
  };
  stripRetiredReaderFields(normalized);
  return normalized;
}

export function loadSettings(): ReaderSettings {
  try {
    const storedSettings = localStorage.getItem(SETTINGS_STORAGE_KEY);

    return storedSettings
      ? normalizeReaderSettings(JSON.parse(storedSettings) as Partial<ReaderSettings>)
      : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function loadSecrets(): ReaderSecrets {
  try {
    const storedSecrets = localStorage.getItem(SECRETS_STORAGE_KEY);

    if (!storedSecrets) {
      return DEFAULT_SECRETS;
    }

    const parsed = JSON.parse(storedSecrets) as Partial<ReaderSecrets> &
      Record<string, unknown>;

    const nextSecrets = {
      ...DEFAULT_SECRETS,
      ...parsed,
      openAlexApiKey: typeof parsed.openAlexApiKey === 'string' ? parsed.openAlexApiKey.trim() : '',
      embeddingApiKey: parsed.embeddingApiKey?.trim() ?? '',
      rerankApiKey: typeof parsed.rerankApiKey === 'string' ? parsed.rerankApiKey.trim() : '',
      qaModelPresets: normalizeQaModelPresets(parsed.qaModelPresets),
    } as ReaderSecrets;
    stripRetiredReaderFields({}, nextSecrets);
    return nextSecrets;
  } catch {
    return DEFAULT_SECRETS;
  }
}

export function mergeReaderConfigWithDefaults(
  value: (Omit<Partial<ReaderConfigFile>, 'settings' | 'secrets'> & {
    settings?: Partial<ReaderSettings> | null;
    secrets?: Partial<ReaderSecrets> | null;
  }) | null | undefined,
  fallbackSettings: ReaderSettings,
  fallbackSecrets: ReaderSecrets,
  defaultPaths: AppDefaultPaths,
): ReaderConfigFile {
  const nextSettings = normalizeReaderSettings({
    ...fallbackSettings,
    ...(value?.settings ?? {}),
  });
  const nextSecrets: ReaderSecrets = {
    ...DEFAULT_SECRETS,
    ...fallbackSecrets,
    ...(value?.secrets ?? {}),
    openAlexApiKey: value?.secrets?.openAlexApiKey ?? fallbackSecrets.openAlexApiKey ?? '',
    embeddingApiKey: value?.secrets?.embeddingApiKey ?? fallbackSecrets.embeddingApiKey ?? '',
    rerankApiKey: value?.secrets?.rerankApiKey ?? fallbackSecrets.rerankApiKey ?? '',
    qaModelPresets: normalizeQaModelPresets(
      value?.secrets?.qaModelPresets ?? fallbackSecrets.qaModelPresets,
    ),
  };
  stripRetiredReaderFields(nextSettings, nextSecrets);

  if (
    (!nextSettings.embeddingBaseUrl.trim() ||
      !nextSettings.embeddingModel.trim() ||
      !nextSecrets.embeddingApiKey.trim()) &&
    nextSettings.ragEmbeddingModelPresetId.trim()
  ) {
    const legacyEmbeddingPreset = normalizeQaModelPresets(nextSecrets.qaModelPresets).find(
      (preset) => preset.id === nextSettings.ragEmbeddingModelPresetId,
    );

    if (legacyEmbeddingPreset) {
      nextSettings.embeddingBaseUrl =
        nextSettings.embeddingBaseUrl.trim() || legacyEmbeddingPreset.baseUrl.trim();
      nextSettings.embeddingModel =
        nextSettings.embeddingModel.trim() || legacyEmbeddingPreset.model.trim();
      nextSecrets.embeddingApiKey =
        nextSecrets.embeddingApiKey.trim() || legacyEmbeddingPreset.apiKey.trim();
    }
  }

  if (!nextSettings.mineruCacheDir.trim()) {
    nextSettings.mineruCacheDir = defaultPaths.mineruCacheDir;
  } else if (looksLikeCorruptedGeneratedPath(nextSettings.mineruCacheDir)) {
    nextSettings.mineruCacheDir = defaultPaths.mineruCacheDir;
  }

  if (!nextSettings.remotePdfDownloadDir.trim()) {
    nextSettings.remotePdfDownloadDir = defaultPaths.remotePdfDownloadDir;
  } else if (looksLikeCorruptedGeneratedPath(nextSettings.remotePdfDownloadDir)) {
    nextSettings.remotePdfDownloadDir = defaultPaths.remotePdfDownloadDir;
  }

  return {
    version: value?.version ?? READER_CONFIG_VERSION,
    settings: nextSettings,
    secrets: nextSecrets,
    zoteroLocalDataDir: value?.zoteroLocalDataDir ?? '',
    leftSidebarCollapsed: value?.leftSidebarCollapsed ?? false,
  };
}

function looksLikeCorruptedGeneratedPath(path: string): boolean {
  const normalizedPath = path.trim();

  if (!normalizedPath) {
    return false;
  }

  const commonMojibakeMarkers = [
    '\u5bee\u20ac\u934f',
    '\u95ab',
    '\u7490',
    '\u934f',
    '\u9435',
    '\ufffd',
  ];
  const hasMojibakeMarker =
    // eslint-disable-next-line no-control-regex -- 需要匹配并剔除不可见控制字符，保持原有字节级语义
    /[\u0000-\u001f]/.test(normalizedPath) ||
    commonMojibakeMarkers.some((marker) => normalizedPath.includes(marker));
  const isGeneratedAppPath = /(?:paperdock-data|paperquay-data|\.mineru-cache|\.downloads|mineru-cache|pdfs)/i.test(
    normalizedPath,
  );

  return hasMojibakeMarker && isGeneratedAppPath;
}

export function mergeLocalPdfPath<T extends { localPdfPath?: string }>(
  current: T,
  incoming: T,
): string | undefined {
  return Object.prototype.hasOwnProperty.call(incoming, 'localPdfPath')
    ? incoming.localPdfPath
    : current.localPdfPath;
}

export function createStandaloneItem(path: string, locale: UiLanguage): WorkspaceItem {
  const filename = getFileNameFromPath(path);
  const title = filename.replace(/\.pdf$/i, '') || pickLocaleText(locale, '未命名 PDF', 'Untitled PDF');
  const workspaceId = `standalone:${path}`;

  return {
    itemKey: workspaceId,
    title,
    creators: pickLocaleText(locale, '独立 PDF', 'Standalone PDF'),
    year: '',
    itemType: 'pdf',
    localPdfPath: path,
    source: 'standalone',
    workspaceId,
    groupKey: workspaceId,
  };
}

export function createNativeLibraryWorkspaceItem(
  paper: LiteraturePaper,
  storageDir?: string | null,
): WorkspaceItem | null {
  const primary = resolvePaperPdfAttachment(paper, { storageDir });
  const pdfVariants = paper.attachments
    .filter(item => !item.missing && (!item.paperId || item.paperId === paper.id) &&
      (!item.availability || item.availability === 'available') &&
      ['pdf', 'translated-pdf', 'version-pdf', 'supplementary-pdf', 'annotated-pdf'].includes(item.kind))
    .map((item) => ({
      attachmentId: item.id,
      path: resolveAttachmentPdfPath(item, { storageDir }),
      contentHash: item.contentHash,
      pageCount: item.pageCount,
      name: item.fileName,
      language: item.language,
      variant: item.kind === 'translated-pdf'
        ? (isSideBySideTranslatedAttachment(item) ? 'sbs' : 'standard') : item.variant,
      label: [item.label, item.versionDate]
        .filter(Boolean).join(' · '),
      role: item.kind === 'translated-pdf'
        ? 'Translated'
        : item.kind === 'supplementary-pdf' ? 'Supplementary'
        : item.kind === 'annotated-pdf' ? 'Annotated'
        : item.id === primary?.attachment.id ? 'Original' : 'Version',
    }))
    .filter((item) => item.path);
  const original = pdfVariants.find(item => item.role === 'Original');
  const active = original ?? pdfVariants[0];
  if (!active) return null;

  const translated = resolvePaperTranslatedPdfAttachment({
    ...paper,
    attachments: paper.attachments.filter(item => pdfVariants.some(variant => variant.attachmentId === item.id)),
  }, { storageDir });
  const workspaceId = `native-library:${paper.id}`;

  return {
    itemKey: paper.id,
    title: paper.title,
    creators: paper.authors.length > 0
      ? paper.authors.map((author) => author.name).join(', ')
      : 'Unknown Authors',
    year: paper.year ?? '',
    itemType: 'pdf',
    attachmentFilename: active.name,
    localPdfPath: active.path,
    translatedPdfPath: translated?.path,
    translatedAttachmentId: translated?.attachment.id,
    primaryAttachmentId: paper.primaryAttachmentId ?? primary?.attachment.id ?? null,
    activeAttachmentId: active.attachmentId,
    sourceRevision: paper.sourceRevision,
    sourcePaused: paper.sourcePaused,
    pdfVariants,
    source: 'native-library',
    workspaceId,
    groupKey: workspaceId,
    ragEnabled: paper.ragEnabled,
  };
}

export function textSignature(value: string): string {
  let hash = 0;

  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(31, hash) + value.charCodeAt(index);
    hash |= 0;
  }

  return `${value.length}:${(hash >>> 0).toString(36)}`;
}

export function chunkItems<T>(items: T[], size: number): T[][] {
  const normalizedSize = Math.max(1, size);
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += normalizedSize) {
    chunks.push(items.slice(index, index + normalizedSize));
  }

  return chunks;
}

export function formatPaperSummaryForLibrary(summary: PaperSummary): string {
  // These fixed English Markdown headings are a stable stored format consumed by MCP,
  // the knowledge base, and agents; localize them only in UI presentation code.
  const sections = [
    ['Overview', summary.overview || summary.abstract],
    ['Background', summary.background],
    ['Research Problem', summary.researchProblem],
    ['Approach', summary.approach],
    ['Experiment Setup', summary.experimentSetup],
    ['Key Findings', summary.keyFindings.join('\n')],
    ['Conclusions', summary.conclusions],
    ['Limitations', summary.limitations],
    ['Takeaways', summary.takeaways.join('\n')],
    ['Keywords', summary.keywords.join(', ')],
  ]
    .map(([title, content]) => [title, content.trim()] as const)
    .filter(([, content]) => content.length > 0)
    .map(([title, content]) => `## ${title}\n${content}`);

  return sections.join('\n\n').trim();
}

export { parseMineruTokens } from '../../services/mineru.ts';
