'use strict';

const { estimateTextTokens } = require('./qaTokenEstimate.cjs');
const yaml = require('js-yaml');

const QA_RESEARCH_SKILLS = [
  {
    id: 'xray', command: '/xray', label: '白板深度精读', labelEn: 'Deep X-Ray', version: '1.0.0',
    summary: '拆核心押注、关键公式与图表张力',
    summaryEn: 'Break down core bets, equations, and figure tensions',
    inputPolicy: 'optional',
    inputPlaceholder: '可直接按 Enter 精读全篇，或指定要深挖的公式、图表或章节…',
    inputPlaceholderEn: 'Press Enter for a full Deep X-Ray, or focus on specific equations, figures, or sections…',
    defaultPrompt: '请对本文做深度精读：拆解核心问题与关键设计押注、核心公式的符号与物理/数学含义、关键图表证据、消融控制及文图一致性。',
    defaultPromptEn: 'Run a Deep X-Ray of this paper: explain the starting problem and central bet, define key equation symbols with an explicitly labeled illustration, examine key figures/tables and ablations, and note prose–figure tensions.',
    starterPrompts: [
      {
        label: '拆解核心创新押注与关键公式',
        labelEn: 'Core bet & key equations',
        prompt: '请拆解本文最核心的设计押注，并逐项解释关键公式的符号定义、物理/数学含义与示意算例。',
        promptEn: 'Explain the paper’s central design bet and walk through the key equations, symbol definitions, and an explicitly labeled illustration.',
      },
      {
        label: '核对正文、图表与消融支撑',
        labelEn: 'Prose, figures & ablations',
        prompt: '请对照正文、关键图表与附录，区分真正起作用的设计选择和装饰性改动，并核查消融证据是否完整。',
        promptEn: 'Cross-check prose, figures, tables, and appendices to separate load-bearing design choices from decorative ones and verify ablation controls.',
      },
    ],
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'paper-card',
    retrievalHints: { preferOutlineFirst: true, preferFiguresAndTables: true, preferAnnotations: true },
    longDocumentHints: { preferOutlineFirst: true, preferSectionRead: true, preferChapterMapReduce: true, preferFiguresAndTables: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'Explain the starting problem and the authors’ central bet. Separate load-bearing design choices from decorative ones; identify ablation controls, or write “未报告” when absent. For core equations define symbols and units, then give a small numerical illustration explicitly labeled as invented illustration, never as measured evidence. Examine tensions among prose, figures, tables and appendices. Attach [Sn] to source claims; distinguish interpretation and missing evidence.',
  },
  {
    id: 'paper-card', command: '/card', label: '结构化论文卡', labelEn: 'Paper Card', version: '1.0.0',
    summary: '生成 8 节结构化论文精读卡',
    summaryEn: 'Generate an 8-section structured paper card',
    inputPolicy: 'optional',
    inputPlaceholder: '可直接按 Enter 生成整篇 8 节论文卡，或补充重点关注部分…',
    inputPlaceholderEn: 'Press Enter to generate the 8-section Paper Card, or add a specific focus…',
    defaultPrompt: '请梳理本文的研究问题、核心方法与假设、关键图表与定量结果、基线与消融验证、作者自述局限及独立审视局限，生成 8 节结构化论文卡。',
    defaultPromptEn: 'Generate the 8-section structured Paper Card covering the research problem, core method and assumptions, key figures and quantitative results, baselines and ablations, limitations, unreported items, and reusable takeaways.',
    starterPrompts: [
      {
        label: '生成全篇 8 节论文卡',
        labelEn: 'Full 8-section paper card',
        prompt: '请完整梳理本文并输出 8 节结构化论文卡，严格区分原文陈述与综合分析。',
        promptEn: 'Build the complete 8-section structured Paper Card for this paper, clearly separating source statements from synthesis.',
      },
      {
        label: '侧重方法假设与可复用点',
        labelEn: 'Focus on assumptions & reuse',
        prompt: '请生成 8 节结构化论文卡，并在核心方法假设、消融缺口与可复用延伸点上展开说明。',
        promptEn: 'Generate the 8-section Paper Card with extra detail on methodological assumptions, ablation gaps, and reusable ideas.',
      },
    ],
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    outputMode: 'structured-card', cardSchemaId: 'paper-card-v1', noteExportPageKind: 'paper-card',
    retrievalHints: { preferOutlineFirst: true, preferFiguresAndTables: true },
    longDocumentHints: { preferOutlineFirst: true, preferSectionRead: true, preferChapterMapReduce: true, preferFiguresAndTables: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'Build eight sections in this order: 研究问题与定位; 核心方法与假设; 关键图表与数值证据; 基线与消融验证; 作者自述局限; 独立审视局限; 未报告/不可评估项; 可复用点与延伸假设. Label source statements “原文陈述 [Sn]” and your interpretations “AI 综合分析”. Never fill missing experiments from general knowledge. Prefer JSON {"schemaId":"paper-card-v1","sections":[{"title":"…","content":"…"}]} with eight sections; Markdown with the same headings is acceptable when JSON is impractical. Preserve [Sn] inside all factual fields.',
  },
  {
    id: 'forensic-audit', command: '/audit', label: '法医级批判体检', labelEn: 'Forensic Audit', version: '1.0.0',
    summary: '逐项核查证据、数值与论证缺口',
    summaryEn: 'Audit claim–evidence alignment, numbers, and gaps',
    inputPolicy: 'optional',
    inputPlaceholder: '可直接按 Enter 体检全篇，或指定重点核查的结论/图表/实验…',
    inputPlaceholderEn: 'Press Enter for a full Forensic Audit, or specify a claim, table, or experiment to check…',
    defaultPrompt: '请对本文进行批判性证据体检：核查核心主张与实验证据匹配度、数值与单位、样本量与消融完整性、图表与正文一致性，并按阻断级/重要/次要分级列出问题。',
    defaultPromptEn: 'Run a Forensic Audit on this paper: check claim–evidence alignment, numbers, units, sample sizes, ablations, and prose–figure consistency, grouped by blocking, major, and minor issues.',
    starterPrompts: [
      {
        label: '核查数据、单位与文图一致性',
        labelEn: 'Numbers, units & prose–figure check',
        prompt: '请重点核查本文的定量数据、量纲单位、样本量以及正文陈述与图表数值是否完全一致。',
        promptEn: 'Audit quantitative numbers, units, sample sizes, and consistency between prose claims and figures/tables.',
      },
      {
        label: '专查基线公平性与消融缺口',
        labelEn: 'Baselines, ablations & alternatives',
        prompt: '请重点审查本文的基线对比是否公平、消融实验是否缺项，以及结论是否存在替代解释。',
        promptEn: 'Audit baseline fairness, missing ablations, causal overclaiming, and competing explanations.',
      },
    ],
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'qa', cloudPrivacyNotice: true, retrievalHints: { preferFiguresAndTables: true },
    longDocumentHints: { preferOutlineFirst: true, preferSectionRead: true, preferFiguresAndTables: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'Audit claim–evidence alignment, numbers, units, sample sizes, and prose–figure consistency. Check causal claims from correlation, non-significance mistaken for equivalence, missing ablations, and competing explanations. Group findings by 阻断级 / 重要 / 次要; give the claim, [Sn], concern and a discriminating check. Distinguish confirmed inconsistencies from suspected issues. State “仅基于已检片段”; mark uncovered areas “未核查”. Absence in retrieved passages is not proof of absence in the paper.',
  },
  {
    id: 'mece-synthesis', command: '/synthesize', label: '多篇 MECE 综述', labelEn: 'MECE Synthesis', version: '1.0.0',
    summary: '构建多文献证据矩阵并做不重叠综合',
    summaryEn: 'Build a cross-paper evidence matrix and MECE synthesis',
    inputPolicy: 'optional',
    inputPlaceholder: '可直接按 Enter 做全维度综述，或写明要重点对比的主题/指标…',
    inputPlaceholderEn: 'Press Enter for a full cross-paper synthesis, or specify comparison themes/metrics…',
    defaultPrompt: '请围绕所选多篇文献，先构建「文献 × 维度」证据矩阵（问题、方法、数据/工况、主要结果、局限），再做不重叠的主题综合与分歧解释。',
    defaultPromptEn: 'Across the active papers, first build a paper × dimension evidence matrix (problem, method, data/conditions, main results, limitations), then synthesize non-overlapping themes and conditional disagreements.',
    starterPrompts: [
      {
        label: '按方法、工况与定量结果对比',
        labelEn: 'Compare methods, conditions & results',
        prompt: '请围绕所选文献，重点按技术路线、实验/工况条件与主要定量结果构建对比矩阵并综合规律。',
        promptEn: 'Compare the active papers across methods, operating conditions, and quantitative results, then synthesize non-overlapping findings.',
      },
      {
        label: '梳理分歧原因与研究空白',
        labelEn: 'Disagreements & research gaps',
        prompt: '请综合所选文献的核心共识、不同条件下的结论分歧原因，以及仍未解决的研究空白。',
        promptEn: 'Synthesize shared findings, explain conditional disagreements across papers, and identify remaining gaps.',
      },
    ],
    allowedScopes: ['selected', 'library'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'synthesis',
    longDocumentHints: { preferOutlineFirst: true, preferChapterMapReduce: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'First build a paper × dimension evidence matrix: problem, method, data/operating conditions, main results, limitations. Each populated cell must name the paper and [Sn]; leave missing cells explicit. Then synthesize non-overlapping themes with within-sentence comparisons across papers. Explain conditional disagreements; mark different operating conditions as incomparable rather than ranking incompatible numbers. End with retrieval coverage, skipped unindexed papers and remaining blind spots. Do not imply exhaustive literature coverage.',
  },
  {
    id: 'idea-stress', command: '/idea', label: '选题与假设压测', labelEn: 'Idea Stress Test', version: '1.0.0',
    summary: '查本地重叠与反例并设计判别实验',
    summaryEn: 'Stress-test an idea against local papers and controls',
    inputPolicy: 'required',
    inputPlaceholder: '写下你的研究想法、假设或拟改进方案，将结合本地文献排查重叠与漏洞…',
    inputPlaceholderEn: 'Describe your research idea or hypothesis to check local overlap, counter-evidence, and discriminating tests…',
    starterPrompts: [
      {
        label: '填入假设压测骨架',
        labelEn: 'Fill hypothesis template',
        prompt: '我的研究想法/假设是：【在此填写思路】\n目标问题：【解决什么痛点】\n请对比本地最相近文献，先指出重叠或反例，再给出判别实验设计。',
        promptEn: 'My research idea / hypothesis: [describe idea]\nTarget problem: [what gap it addresses]\nCompare against the closest local papers, surface overlap or contradictions first, and propose discriminating experiments.',
      },
      {
        label: '基于本文局限延伸选题',
        labelEn: 'Extend from this paper’s limits',
        prompt: '基于当前论文的局限，我计划【填写拟改进方向】，请压测该延伸选题的重叠风险、替代解释与验证实验。',
        promptEn: 'Building on this paper’s limitations, I plan to [describe improvement]. Stress-test overlap risks, competing explanations, and discriminating checks.',
      },
    ],
    allowedScopes: ['current', 'selected', 'library'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'structure-grounded',
    noteExportPageKind: 'concept',
    longDocumentHints: { preferOutlineFirst: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'Compare the idea with the closest 3–5 available local papers along explicit difference axes, citing [Sn]. If fewer are available disclose that gap. Put substantial overlap or contradiction by an existing baseline first. Develop: observation → core hypothesis → competing explanations → discriminating experiments and negative controls → feasibility risks. Separate proposed predictions from observations. State that novelty was checked only within the local library and the active scope, never globally.',
  },
  {
    id: 'evidence-polish', command: '/polish', label: '证据写作与润色', labelEn: 'Evidence Polish', version: '1.0.0',
    summary: '基于文献证据起草或保守学术润色',
    summaryEn: 'Evidence-grounded drafting or conservative academic editing',
    inputPolicy: 'required',
    inputPlaceholder: '粘贴待润色段落，或说明要基于文献起草的小节内容…',
    inputPlaceholderEn: 'Paste a draft to polish conservatively, or describe a section to draft from paper evidence…',
    starterPrompts: [
      {
        label: '填入保守润色模板',
        labelEn: 'Fill conservative polish template',
        prompt: '请对下面这段草稿做保守学术润色（去套话与夸大词，并单列可能改变语义的改动表）：\n【在此粘贴草稿】',
        promptEn: 'Conservatively polish the draft below (remove inflated prose, and list any meaning-affecting edits in a table):\n[paste draft here]',
      },
      {
        label: '填入证据起草模板',
        labelEn: 'Fill evidence drafting template',
        prompt: '请严格基于当前范围文献的已检证据，起草一段【Related Work / 方法对比 / 实验分析】，每条事实标注 [Sn]。',
        promptEn: 'Draft a concise [Related Work / method comparison / results] paragraph grounded strictly in the retrieved evidence, citing [Sn] for each claim.',
      },
    ],
    allowedScopes: ['current', 'selected', 'library'], recommendedRetrievalMode: 'single', minLocatorLevel: 'structure-grounded',
    noteExportPageKind: 'qa', cloudPrivacyNotice: true,
    longDocumentHints: { preferSectionRead: true, outlineDefaultMaxDepth: 2 },
    promptDelta: 'For evidence-based drafting, anchor each factual claim to [Sn]; omit or flag unsupported facts rather than inventing them. For conservative academic editing, separate language-only fluency edits from changes that might affect scientific meaning or claim strength. Present the latter in an original/revised sentence table for author approval. Remove inflated adjectives and mechanical connectors. Return usable prose plus the necessary meaning-change table, without internal checking chatter. Preserve uncertainty, numbers, units and citations.',
  },
];

const BUILTIN_RESEARCH_COMMANDS = new Set(QA_RESEARCH_SKILLS.map((skill) => skill.command));
const FORBIDDEN_CUSTOM_KEYS = new Set([
  'system', 'systemprompt', 'promptsystem', 'l1', 'l1rules', 'evidencepolicy',
  'citationpolicy', 'override', 'overrides', 'priority', 'role', 'tools',
  'allowuncited', 'disableevidence', 'disablecitations', 'bypassevidence',
  'bypassl1', 'rawjavascript', 'script', 'exec', 'executable',
]);
const FORBIDDEN_TEXT = /<\s*script\b|javascript\s*:|eval\s*\(|new\s+Function|require\s*\(|import\s*\(|child_process|file:\/\//i;
const ABSOLUTE_OR_TRAVERSAL_PATH = /(?:[a-z]:[\\/]|(?:^|[\s"'(])\/(?:\/|(?:etc|Users|home|var|tmp)(?:[\\/]|$))|(?:^|[\s\\/])\.\.(?:[\\/]|$))/i;
const CUSTOM_COMMAND_PATTERN = /^\/[a-z][a-z0-9-]{1,23}$/;
const MAX_CUSTOM_SKILLS = 20;

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectUnsafeValues(value, keyPath = '') {
  const findings = [];
  if (typeof value === 'string') {
    if (FORBIDDEN_TEXT.test(value) || ABSOLUTE_OR_TRAVERSAL_PATH.test(value)) findings.push(keyPath || 'value');
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findings.push(...collectUnsafeValues(item, `${keyPath}[${index}]`)));
    return findings;
  }
  if (plainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (FORBIDDEN_CUSTOM_KEYS.has(normalizedKey)) findings.push(keyPath ? `${keyPath}.${key}` : key);
      findings.push(...collectUnsafeValues(item, keyPath ? `${keyPath}.${key}` : key));
    }
  }
  return findings;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeStarterPrompts(list) {
  if (!Array.isArray(list)) return [];
  const normalized = [];
  for (const item of list) {
    if (!plainObject(item)) continue;
    const label = text(item.label);
    const prompt = text(item.prompt);
    const labelEn = text(item.labelEn);
    const promptEn = text(item.promptEn);
    if (!label && !prompt) continue;
    normalized.push({
      label,
      ...(labelEn ? { labelEn } : {}),
      prompt,
      ...(promptEn ? { promptEn } : {}),
    });
  }
  return normalized;
}

function normalizeLongDocumentHints(raw) {
  if (!plainObject(raw)) return undefined;
  /** @type {Record<string, boolean | number>} */
  const normalized = {};
  for (const key of ['preferOutlineFirst', 'preferSectionRead', 'preferChapterMapReduce', 'preferFiguresAndTables']) {
    if (typeof raw[key] === 'boolean') normalized[key] = raw[key];
  }
  if (Number.isInteger(raw.outlineDefaultMaxDepth) && raw.outlineDefaultMaxDepth >= 1 && raw.outlineDefaultMaxDepth <= 6) {
    normalized.outlineDefaultMaxDepth = raw.outlineDefaultMaxDepth;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function getSkillLongDocumentHints(skill) {
  if (!plainObject(skill)) return null;
  return normalizeLongDocumentHints(skill.longDocumentHints) ?? null;
}

function normalizeCustomSkill(skill) {
  const source = plainObject(skill) ? skill : {};
  const command = text(source.command || source.slashCommand).toLowerCase();
  const summaryEn = text(source.summaryEn);
  const inputPolicy = source.inputPolicy === 'required' ? 'required' : source.inputPolicy === 'optional' ? 'optional' : undefined;
  const inputPlaceholder = text(source.inputPlaceholder);
  const inputPlaceholderEn = text(source.inputPlaceholderEn);
  const defaultPrompt = text(source.defaultPrompt);
  const defaultPromptEn = text(source.defaultPromptEn);
  const starterPrompts = normalizeStarterPrompts(source.starterPrompts);
  const longDocumentHints = normalizeLongDocumentHints(source.longDocumentHints);
  return {
    id: text(source.id),
    command,
    slashCommand: command,
    label: text(source.label),
    labelEn: text(source.labelEn || source.label),
    summary: text(source.summary),
    ...(summaryEn ? { summaryEn } : {}),
    ...(inputPolicy ? { inputPolicy } : {}),
    ...(inputPlaceholder ? { inputPlaceholder } : {}),
    ...(inputPlaceholderEn ? { inputPlaceholderEn } : {}),
    ...(defaultPrompt ? { defaultPrompt } : {}),
    ...(defaultPromptEn ? { defaultPromptEn } : {}),
    ...(starterPrompts.length ? { starterPrompts } : {}),
    version: text(source.version) || '1.0.0',
    allowedScopes: Array.isArray(source.allowedScopes) ? source.allowedScopes.filter((item) => ['current', 'selected', 'library'].includes(item)) : ['current'],
    recommendedRetrievalMode: source.recommendedRetrievalMode === 'adaptive' ? 'adaptive' : 'single',
    minLocatorLevel: source.minLocatorLevel === 'page-grounded' ? 'page-grounded' : 'structure-grounded',
    noteExportPageKind: ['paper-card', 'synthesis', 'concept', 'qa'].includes(source.noteExportPageKind)
      ? source.noteExportPageKind : 'qa',
    outputMode: source.outputMode === 'structured-card' ? 'structured-card' : 'markdown',
    ...(text(source.cardSchemaId) ? { cardSchemaId: text(source.cardSchemaId) } : {}),
    ...(source.cloudPrivacyNotice === true ? { cloudPrivacyNotice: true } : {}),
    ...(plainObject(source.retrievalHints) ? { retrievalHints: { ...source.retrievalHints } } : {}),
    ...(longDocumentHints ? { longDocumentHints } : {}),
    promptDelta: text(source.promptDelta),
    custom: true,
  };
}

function validateCustomResearchSkill(skill, existingSkills = [], quickTemplates = []) {
  const errors = [];
  const normalized = normalizeCustomSkill(skill);
  const existing = Array.isArray(existingSkills) ? existingSkills : [];
  const quick = Array.isArray(quickTemplates) ? quickTemplates : [];
  const unsafe = collectUnsafeValues(skill);
  const rawInputPolicy = plainObject(skill) ? skill.inputPolicy : undefined;
  const rawStarterPrompts = plainObject(skill) ? skill.starterPrompts : undefined;

  if (!plainObject(skill)) errors.push('技能必须是 JSON/YAML 对象。');
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(normalized.id)) errors.push('id 必须以小写字母开头，只能包含小写字母、数字和连字符。');
  if (!CUSTOM_COMMAND_PATTERN.test(normalized.command)) errors.push('command 必须匹配 /^\\/[a-z][a-z0-9-]{1,23}$/。');
  if (normalized.label.length < 1 || normalized.label.length > 24) errors.push('label 长度必须为 1–24 个字符。');
  if (normalized.summary.length > 160) errors.push('summary 不能超过 160 个字符。');
  if ((normalized.summaryEn ?? '').length > 160) errors.push('summaryEn 不能超过 160 个字符。');
  if (rawInputPolicy !== undefined && rawInputPolicy !== '' && rawInputPolicy !== 'optional' && rawInputPolicy !== 'required') {
    errors.push('inputPolicy 必须为 optional 或 required。');
  }
  if ((normalized.inputPlaceholder ?? '').length > 240 || (normalized.inputPlaceholderEn ?? '').length > 240) {
    errors.push('inputPlaceholder 不能超过 240 个字符。');
  }
  if ((normalized.defaultPrompt ?? '').length > 300 || (normalized.defaultPromptEn ?? '').length > 300) {
    errors.push('defaultPrompt 不能超过 300 个字符。');
  }
  if (rawStarterPrompts !== undefined) {
    if (!Array.isArray(rawStarterPrompts)) {
      errors.push('starterPrompts 必须是数组。');
    } else if (rawStarterPrompts.length > 4) {
      errors.push('starterPrompts 最多 4 条。');
    } else {
      for (const item of rawStarterPrompts) {
        if (!plainObject(item)) { errors.push('starterPrompts 每项必须是对象。'); continue; }
        const itemLabel = text(item.label);
        const itemPrompt = text(item.prompt);
        const itemLabelEn = text(item.labelEn);
        const itemPromptEn = text(item.promptEn);
        if (!itemLabel || itemLabel.length > 40 || itemLabelEn.length > 40) errors.push('starterPrompts.label 长度必须为 1–40 个字符。');
        if (!itemPrompt || itemPrompt.length > 300 || itemPromptEn.length > 300) errors.push('starterPrompts.prompt 长度必须为 1–300 个字符。');
      }
    }
  }
  if (!normalized.promptDelta) errors.push('promptDelta 不能为空。');
  if (estimateTextTokens(normalized.promptDelta) > 450) errors.push('promptDelta 不能超过 450 tokens。');
  if (!normalized.allowedScopes.length) errors.push('allowedScopes 至少需要包含一个合法范围。');
  if (unsafe.length) errors.push(`检测到不安全内容或路径：${[...new Set(unsafe)].join(', ')}`);

  const allSkills = [...QA_RESEARCH_SKILLS, ...existing];
  if (allSkills.some((item) => item.id === normalized.id && item !== skill)) errors.push(`技能 id 已存在：${normalized.id}`);
  if (allSkills.some((item) => item.command === normalized.command && item !== skill)) errors.push(`科研命令已存在：${normalized.command}`);
  if (BUILTIN_RESEARCH_COMMANDS.has(normalized.command)) errors.push(`不能覆盖内置科研命令：${normalized.command}`);
  if (quick.some((item) => text(item?.command).toLowerCase() === normalized.command)) errors.push(`不能与快捷模板命令冲突：${normalized.command}`);
  if (existing.some((item) => item !== skill && item?.id === normalized.id)) errors.push(`自定义技能 id 重复：${normalized.id}`);
  if (existing.some((item) => item !== skill && text(item?.command).toLowerCase() === normalized.command)) errors.push(`自定义技能命令重复：${normalized.command}`);

  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    skill: errors.length === 0 ? normalized : null,
    normalized,
    errors: [...new Set(errors)],
  };
}

function validateCustomResearchSkillsList(list, quickTemplates = []) {
  const entries = Array.isArray(list) ? list : [];
  const errors = [];
  const skills = [];
  if (!Array.isArray(list)) errors.push('自定义科研技能必须是数组。');
  if (entries.length > MAX_CUSTOM_SKILLS) errors.push(`自定义科研技能最多 ${MAX_CUSTOM_SKILLS} 个。`);
  for (const entry of entries.slice(0, MAX_CUSTOM_SKILLS)) {
    const result = validateCustomResearchSkill(entry, skills, quickTemplates);
    if (result.ok && result.skill) skills.push(result.skill);
    else errors.push(...result.errors);
  }
  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    skills: errors.length === 0 ? skills : skills,
    normalized: skills,
    errors: [...new Set(errors)],
  };
}

function parseCustomResearchSkillsImport(source, quickTemplates = []) {
  let parsed;
  let format = 'unknown';
  try {
    parsed = JSON.parse(String(source ?? ''));
    format = 'json';
  } catch {
    try {
      parsed = yaml.load(String(source ?? ''));
      format = 'yaml';
    } catch (error) {
      return { ok: false, valid: false, skills: [], errors: [`导入内容不是有效的 JSON/YAML：${error.message}`], format: 'unknown' };
    }
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.skills;
  const result = validateCustomResearchSkillsList(list, quickTemplates);
  return { ...result, format };
}

function serializeCustomResearchSkillsExport(skills, format = 'json') {
  const result = validateCustomResearchSkillsList(skills, []);
  if (!result.ok) {
    throw new Error(result.errors.join('；'));
  }
  if (format === 'yaml') {
    return yaml.dump(result.skills, { noRefs: true, lineWidth: 120, sortKeys: false });
  }
  if (format !== 'json') throw new Error(`Unsupported custom research skill export format: ${format}`);
  return `${JSON.stringify(result.skills, null, 2)}\n`;
}

function availableSkills(customSkills = []) {
  return [...QA_RESEARCH_SKILLS, ...(Array.isArray(customSkills) ? customSkills : [])];
}

function getQaResearchSkill(id, customSkills = []) {
  return availableSkills(customSkills).find((skill) => skill.id === id) ?? null;
}

function findQaResearchSkillBySlashCommand(input, customSkills = []) {
  const command = String(input ?? '').trim().split(/\s/, 1)[0].toLowerCase();
  return availableSkills(customSkills).find((skill) => skill.command === command) ?? null;
}

function parseQaResearchSkillCommand(input, customSkills = []) {
  const skill = findQaResearchSkillBySlashCommand(input, customSkills);
  return { skill, question: skill ? String(input).trim().slice(skill.command.length).trim() : String(input ?? '') };
}

module.exports = {
  QA_RESEARCH_SKILLS,
  availableSkills,
  BUILTIN_RESEARCH_COMMANDS,
  CUSTOM_COMMAND_PATTERN,
  MAX_CUSTOM_SKILLS,
  getQaResearchSkill,
  getSkillLongDocumentHints,
  findQaResearchSkillBySlashCommand,
  parseQaResearchSkillCommand,
  normalizeCustomSkill,
  validateCustomResearchSkill,
  validateCustomResearchSkillsList,
  parseCustomResearchSkillsImport,
  serializeCustomResearchSkillsExport,
};
