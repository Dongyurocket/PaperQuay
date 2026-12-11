'use strict';

const { estimateTextTokens } = require('./qaTokenEstimate.cjs');
const yaml = require('js-yaml');

const QA_RESEARCH_SKILLS = [
  {
    id: 'xray', command: '/xray', label: '白板深度精读', labelEn: 'Deep X-Ray', version: '1.0.0',
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'paper-card',
    retrievalHints: { preferOutlineFirst: true, preferFiguresAndTables: true, preferAnnotations: true },
    promptDelta: 'Explain the starting problem and the authors’ central bet. Separate load-bearing design choices from decorative ones; identify ablation controls, or write “未报告” when absent. For core equations define symbols and units, then give a small numerical illustration explicitly labeled as invented illustration, never as measured evidence. Examine tensions among prose, figures, tables and appendices. Attach [Sn] to source claims; distinguish interpretation and missing evidence.',
  },
  {
    id: 'paper-card', command: '/card', label: '结构化论文卡', labelEn: 'Paper Card', version: '1.0.0',
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    outputMode: 'structured-card', cardSchemaId: 'paper-card-v1', noteExportPageKind: 'paper-card',
    retrievalHints: { preferOutlineFirst: true, preferFiguresAndTables: true },
    promptDelta: 'Build eight sections in this order: 研究问题与定位; 核心方法与假设; 关键图表与数值证据; 基线与消融验证; 作者自述局限; 独立审视局限; 未报告/不可评估项; 可复用点与延伸假设. Label source statements “原文陈述 [Sn]” and your interpretations “AI 综合分析”. Never fill missing experiments from general knowledge. Prefer JSON {"schemaId":"paper-card-v1","sections":[{"title":"…","content":"…"}]} with eight sections; Markdown with the same headings is acceptable when JSON is impractical. Preserve [Sn] inside all factual fields.',
  },
  {
    id: 'forensic-audit', command: '/audit', label: '法医级批判体检', labelEn: 'Forensic Audit', version: '1.0.0',
    allowedScopes: ['current'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'qa', cloudPrivacyNotice: true, retrievalHints: { preferFiguresAndTables: true },
    promptDelta: 'Audit claim–evidence alignment, numbers, units, sample sizes, and prose–figure consistency. Check causal claims from correlation, non-significance mistaken for equivalence, missing ablations, and competing explanations. Group findings by 阻断级 / 重要 / 次要; give the claim, [Sn], concern and a discriminating check. Distinguish confirmed inconsistencies from suspected issues. State “仅基于已检片段”; mark uncovered areas “未核查”. Absence in retrieved passages is not proof of absence in the paper.',
  },
  {
    id: 'mece-synthesis', command: '/synthesize', label: '多篇 MECE 综述', labelEn: 'MECE Synthesis', version: '1.0.0',
    allowedScopes: ['selected', 'library'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'page-grounded',
    noteExportPageKind: 'synthesis',
    promptDelta: 'First build a paper × dimension evidence matrix: problem, method, data/operating conditions, main results, limitations. Each populated cell must name the paper and [Sn]; leave missing cells explicit. Then synthesize non-overlapping themes with within-sentence comparisons across papers. Explain conditional disagreements; mark different operating conditions as incomparable rather than ranking incompatible numbers. End with retrieval coverage, skipped unindexed papers and remaining blind spots. Do not imply exhaustive literature coverage.',
  },
  {
    id: 'idea-stress', command: '/idea', label: '选题与假设压测', labelEn: 'Idea Stress Test', version: '1.0.0',
    allowedScopes: ['current', 'selected', 'library'], recommendedRetrievalMode: 'adaptive', minLocatorLevel: 'structure-grounded',
    noteExportPageKind: 'concept',
    promptDelta: 'Compare the idea with the closest 3–5 available local papers along explicit difference axes, citing [Sn]. If fewer are available disclose that gap. Put substantial overlap or contradiction by an existing baseline first. Develop: observation → core hypothesis → competing explanations → discriminating experiments and negative controls → feasibility risks. Separate proposed predictions from observations. State that novelty was checked only within the local library and the active scope, never globally.',
  },
  {
    id: 'evidence-polish', command: '/polish', label: '证据写作与润色', labelEn: 'Evidence Polish', version: '1.0.0',
    allowedScopes: ['current', 'selected', 'library'], recommendedRetrievalMode: 'single', minLocatorLevel: 'structure-grounded',
    noteExportPageKind: 'qa', cloudPrivacyNotice: true,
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

function normalizeCustomSkill(skill) {
  const source = plainObject(skill) ? skill : {};
  const command = text(source.command || source.slashCommand).toLowerCase();
  return {
    id: text(source.id),
    command,
    slashCommand: command,
    label: text(source.label),
    labelEn: text(source.labelEn || source.label),
    summary: text(source.summary),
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

  if (!plainObject(skill)) errors.push('技能必须是 JSON/YAML 对象。');
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(normalized.id)) errors.push('id 必须以小写字母开头，只能包含小写字母、数字和连字符。');
  if (!CUSTOM_COMMAND_PATTERN.test(normalized.command)) errors.push('command 必须匹配 /^\\/[a-z][a-z0-9-]{1,23}$/。');
  if (normalized.label.length < 1 || normalized.label.length > 24) errors.push('label 长度必须为 1–24 个字符。');
  if (normalized.summary.length > 160) errors.push('summary 不能超过 160 个字符。');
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
  findQaResearchSkillBySlashCommand,
  parseQaResearchSkillCommand,
  normalizeCustomSkill,
  validateCustomResearchSkill,
  validateCustomResearchSkillsList,
  parseCustomResearchSkillsImport,
  serializeCustomResearchSkillsExport,
};
