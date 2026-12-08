import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  enhanceHtmlFragmentForSandbox,
  findCitationByHref,
  injectCitationLinks,
  replaceCitationsWithNoteAnchorLinks,
} from '../src/features/reader/readerQaCitations.ts';
import {
  expandQuickTemplateCommand,
  filterQuickTemplates,
  formatQaSessionAsMarkdown,
  parseQaDirectives,
  resolveQaDirectives,
} from '../src/features/reader/readerQaCommands.ts';
import {
  buildQaNoteAppendPatch,
  buildQaNoteContent,
} from '../src/features/reader/readerQaNote.ts';
import {
  ReaderQaStreamStore,
  buildStreamedQaSession,
} from '../src/features/reader/readerAssistantSidebarProps.ts';
import {
  resolveSidebarEffectivePanel,
  shouldRenderAssistantSidebar,
} from '../src/features/reader/readerDetachedSidebar.ts';
import {
  DEFAULT_QA_QUICK_TEMPLATES,
  normalizeQaQuickTemplates,
  resolveNoteDistillOutputLanguage,
} from '../src/features/reader/readerShared.ts';
import { notePolishTextToNodes } from '../src/features/notes/notePolish.ts';
import type {
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatSession,
  PaperAnnotation,
  PositionedMineruBlock,
} from '../src/types/reader.ts';
import type { Note } from '../src/types/notes.ts';

const require = createRequire(import.meta.url);
const prompts = require('../electron/backend/prompts/index.cjs') as {
  PROMPT_REGISTRY: Record<string, { id: string; version: string }>;
  PROMPT_VERSIONS: Record<string, string>;
  buildQaMessages: (input: Record<string, unknown>) => Array<{ role: string; content: string }>;
  buildPaperSummaryPrompt: (options?: Record<string, unknown>) => string;
  trimSummaryDocumentForContextWindow: (
    documentText: string,
    options?: { contextWindow?: number; maxOutputTokens?: number },
  ) => { text: string; truncated: boolean; droppedSections: string[] };
  parseAndNormalizeSummaryResponse: (
    rawContent: string,
    options?: { title?: string },
  ) => {
    title: string;
    originalTitle: string;
    abstract: string;
    overview: string;
    background: string;
    researchProblem: string;
    approach: string;
    experimentSetup: string;
    keyFindings: string[];
    conclusions: string;
    limitations: string;
    takeaways: string[];
    keywords: string[];
  };
  buildAcademicTranslationPrompt: (options: Record<string, unknown>) => string;
  buildTitleTranslationPrompt: (options: Record<string, unknown>) => string;
  buildBatchTranslationPrompt: (options: Record<string, unknown>) => string;
  buildNoteDistillPrompt: (options: Record<string, unknown>) => string;
  parseNoteDistillResponse: (rawContent: string, fallbackKind: string) => {
    kind: string;
    title: string;
    summary: string;
    body: string;
    tags: string[];
  };
  buildMetadataExtractionPrompt: () => string;
  buildBlockReparseSystemPrompt: (options: Record<string, unknown>) => string;
  buildBlockReparseUserContent: (options: Record<string, unknown>) => string;
  repairJsonLatexBackslashes: (raw: string) => string;
};

const { sanitizeReparsedOutput } = require('../src/shared/blockReparseSanitizer.cjs') as {
  sanitizeReparsedOutput: (raw: string) => string;
};
const { SUMMARY_PROMPT_VERSION } = require('../src/shared/promptVersions.cjs') as {
  SUMMARY_PROMPT_VERSION: string;
};

// ============================================================================
// 1. Unified Prompt Registry Contract
// ============================================================================

test('Prompt Registry exposes all 7 prompt modules and syncs SUMMARY_PROMPT_VERSION', () => {
  const expectedIds = [
    'qa',
    'summary',
    'translation',
    'noteDistill',
    'metadata',
    'blockReparse',
    'queryRewrite',
  ];

  for (const id of expectedIds) {
    assert.ok(prompts.PROMPT_REGISTRY[id], `missing prompt registry entry: ${id}`);
    assert.ok(prompts.PROMPT_REGISTRY[id].version, `missing version for ${id}`);
  }

  assert.equal(prompts.PROMPT_VERSIONS.summary, SUMMARY_PROMPT_VERSION);
  assert.equal(SUMMARY_PROMPT_VERSION, 'summary-prompt-v6');
  assert.ok(prompts.buildPaperSummaryPrompt().includes(
    'If the paper contains internal numerical discrepancies or differing definitions across sections, tables, or figures (e.g. prose vs. table values), report both values with their context/location instead of silently reconciling them into a single figure.',
  ));
});

test('QA prompt enforces [S1] evidence boundaries in both Markdown and HTML modes and appends additionalInstructions safely', () => {
  const mdMsgs = prompts.buildQaMessages({
    qaScopeMode: 'current',
    renderMode: 'markdown',
    title: 'Turbulent Jet Acoustics',
    documentText: '# Source [S1]\nPage 2\nMeasured peak SPL = 94.2 dB.',
    additionalInstructions: 'Prefer concise bullet points.',
    messages: [{ role: 'user', content: 'What is the peak SPL?' }],
  });

  assert.equal(mdMsgs[0].role, 'system');
  assert.match(mdMsgs[0].content, /\[S1\]/);
  assert.match(mdMsgs[0].content, /distinguish/i);
  assert.match(mdMsgs[0].content, /Additional user preferences/i);
  const coreIdx = mdMsgs[0].content.indexOf('[S1]');
  const addIdx = mdMsgs[0].content.indexOf('Prefer concise bullet points.');
  assert.ok(addIdx > coreIdx, 'additionalInstructions must appear after protected core contract');

  const htmlMsgs = prompts.buildQaMessages({
    qaScopeMode: 'current',
    answerRenderMode: 'html',
    title: 'Turbulent Jet Acoustics',
    documentText: '# Source [S1]\nPage 2\nMeasured peak SPL = 94.2 dB.',
    messages: [{ role: 'user', content: 'Summarize results visually' }],
  });
  assert.match(htmlMsgs[0].content, /\[S1\]/);
  assert.match(htmlMsgs[0].content, /NEVER fabricate/i);
});

test('Translation prompts support Glossary, Style Rules, Title mode, and LaTeX JSON escape hints', () => {
  const sys = prompts.buildAcademicTranslationPrompt({
    targetLanguage: 'Simplified Chinese',
    paperTitle: 'Aeroacoustic Noise of Ducted Rotors',
    glossary: 'ducted rotor => 涵道旋翼',
    styleRules: '保持流体力学专业术语简洁准确',
  });
  assert.match(sys, /Aeroacoustic Noise of Ducted Rotors/);
  assert.match(sys, /ducted rotor => 涵道旋翼/);
  assert.match(sys, /保持流体力学专业术语简洁准确/);

  const titlePrompt = prompts.buildTitleTranslationPrompt({
    targetLanguage: 'Simplified Chinese',
    glossary: 'rotor => 旋翼',
  });
  assert.match(titlePrompt, /academic paper title/i);
  assert.match(titlePrompt, /rotor => 旋翼/);

  const batchPrompt = prompts.buildBatchTranslationPrompt({
    targetLanguage: 'Simplified Chinese',
    paperTitle: 'Aeroacoustic Noise',
  });
  assert.match(batchPrompt, /\\\\alpha|double backslash|escape/i);
});

test('Metadata prompt includes bookSection and CNKI bilingual front-page noise resistance', () => {
  const prompt = prompts.buildMetadataExtractionPrompt();
  assert.match(prompt, /bookSection/);
  assert.match(prompt, /CNKI|header|footer|watermark/i);
  assert.match(prompt, /bilingual/i);
});

test('Block reparse prompt passes blockType, isolates customPrompt in user message, and sanitizer strips unclosed <think>', () => {
  const systemPrompt = prompts.buildBlockReparseSystemPrompt({
    blockType: 'equation',
    imageDataUrl: 'data:image/png;base64,AA==',
  });
  const userContent = prompts.buildBlockReparseUserContent({
    blockType: 'equation',
    text: 'E = m c ^ 2',
    customPrompt: 'Ensure display math uses aligned environment.',
  });

  assert.match(systemPrompt, /equation/i);
  assert.equal(prompts.PROMPT_VERSIONS.blockReparse, 'block-reparse-v3');
  assert.match(systemPrompt, /U\+FFFD/);
  assert.match(systemPrompt, /private-use garbled glyph/);
  assert.match(systemPrompt, /Cambria Math/);
  assert.match(systemPrompt, /coeficient.*coefficient/);
  assert.match(systemPrompt, /eficiency.*efficiency/);
  assert.match(systemPrompt, /in tentionally.*intentionally/);
  assert.doesNotMatch(systemPrompt, /Ensure display math uses aligned/);
  assert.match(userContent, /Additional User Request/);
  assert.match(userContent, /Ensure display math uses aligned environment\./);

  assert.equal(
    sanitizeReparsedOutput('<think>analyzing symbol...\nstill thinking'),
    '',
    'unclosed <think> with no trailing content should sanitize cleanly',
  );
  assert.equal(
    sanitizeReparsedOutput('<think>reasoning...</think>\n```markdown\n$$E = mc^2$$\n```'),
    '$$E = mc^2$$',
  );
  assert.equal(
    sanitizeReparsedOutput('Here is the corrected text:\nResult value = 42.'),
    'Result value = 42.',
  );
});

// ============================================================================
// 2. Summary Smart Budget Trimming & JSON/LaTeX Tolerance
// ============================================================================

test('Summary prompt omits redundant abstract field, preserves originalTitle, and normalizes Simplified Chinese', () => {
  const prompt = prompts.buildPaperSummaryPrompt({
    outputLanguage: 'Chinese',
    additionalInstructions: 'Highlight boundary conditions.',
  });
  assert.match(prompt, /Simplified Chinese/);
  assert.match(prompt, /originalTitle/);
  assert.match(prompt, /limitations/);
  assert.doesNotMatch(prompt, /"abstract"\s*:/);
  assert.match(prompt, /Highlight boundary conditions\./);
});

test('trimSummaryDocumentForContextWindow retains core sections and drops References/Appendix first', () => {
  const titleAndAbstract = '# High-Efficiency LES Solver\n\n## Abstract\nWe introduce a fast solver achieving 2.4x speedup.\n\n';
  const intro = '## 1. Introduction\n' + 'Introduction background details. '.repeat(80) + '\n\n';
  const method = '## 2. Methodology\n' + 'Core governing equations and discretization. '.repeat(80) + '\n\n';
  const results = '## 3. Experiments and Results\n' + 'Measured error dropped by 18.5%. '.repeat(80) + '\n\n';
  const conclusion = '## 4. Conclusion\nThe method scales linearly.\n\n';
  const references = '## References\n' + '[1] Doe et al., JFM 2020. '.repeat(400) + '\n\n';
  const appendix = '## Appendix A\n' + 'Auxiliary derivation table row. '.repeat(400);

  const fullDoc = titleAndAbstract + intro + method + results + conclusion + references + appendix;
  const trimmed = prompts.trimSummaryDocumentForContextWindow(fullDoc, {
    contextWindow: 4096,
    maxOutputTokens: 1024,
  });

  assert.equal(trimmed.truncated, true);
  assert.match(trimmed.text, /High-Efficiency LES Solver/);
  assert.match(trimmed.text, /Methodology/);
  assert.match(trimmed.text, /Conclusion/);
  assert.ok(trimmed.droppedSections.length > 0, 'should record dropped low-priority sections');
  assert.ok(trimmed.text.length < fullDoc.length);
});

test('parseAndNormalizeSummaryResponse repairs single-backslash LaTeX and coerces malformed fields', () => {
  const raw = `{
    "title": "基于 $\\alpha$-滤波的大涡模拟",
    "originalTitle": "Large-Eddy Simulation with \\alpha-Filtering",
    "overview": "提出 $\\frac{\\partial u}{\\partial t}$ 近似模型，提升 $\\theta$-格式精度。",
    "background": "高雷诺数仿真需求。",
    "researchProblem": "高雷诺数下 $\\tau_{ij}$ 建模困难。",
    "approach": "结合 $\\nabla \\cdot u = 0$ 约束。",
    "experimentSetup": "Re = 1e6，对比传统 Smagorinsky。",
    "keyFindings": "1. 误差降低 15%\\n2. 计算耗时减半",
    "conclusions": "方法具有工程可行性。",
    "limitations": "原文未显式讨论",
    "takeaways": ["适合工程计算", "需进一步验证高马赫数"],
    "keywords": "LES, 气动噪声, \\theta-scheme"
  }`;

  const parsed = prompts.parseAndNormalizeSummaryResponse(raw, { title: 'Fallback Title' });
  assert.equal(parsed.title, '基于 $\\alpha$-滤波的大涡模拟');
  assert.equal(parsed.originalTitle, 'Large-Eddy Simulation with \\alpha-Filtering');
  assert.match(parsed.overview, /\\frac/);
  assert.match(parsed.overview, /\\theta/);
  assert.match(parsed.researchProblem, /\\tau_\{ij\}/);
  assert.match(parsed.approach, /\\nabla/);
  assert.ok(Array.isArray(parsed.keyFindings) && parsed.keyFindings.length >= 2);
  assert.ok(Array.isArray(parsed.keywords) && parsed.keywords.length === 3);
  assert.equal(parsed.abstract, '', 'omitted abstract stays empty string for backward compatibility');
});

// ============================================================================
// 3. Note Distill Error Handling & Markdown -> Tiptap Rich Fidelity
// ============================================================================

test('Note distill supports outputLanguage override and rejects invalid JSON cleanly', () => {
  assert.equal(
    resolveNoteDistillOutputLanguage({ noteDistillOutputLanguage: 'Simplified Chinese', uiLanguage: 'en-US' }),
    'Simplified Chinese',
  );
  assert.equal(
    resolveNoteDistillOutputLanguage({ noteDistillOutputLanguage: 'English', uiLanguage: 'zh-CN' }),
    'English',
  );
  assert.equal(
    resolveNoteDistillOutputLanguage({ noteDistillOutputLanguage: 'follow-ui', uiLanguage: 'zh-CN' }),
    'Simplified Chinese',
  );
  assert.equal(
    resolveNoteDistillOutputLanguage({ noteDistillOutputLanguage: 'follow-excerpt', uiLanguage: 'zh-CN' }),
    'follow-excerpt',
  );

  const prompt = prompts.buildNoteDistillPrompt({
    outputLanguage: 'Simplified Chinese',
  });
  assert.match(prompt, /Simplified Chinese/);

  assert.throws(
    () => prompts.parseNoteDistillResponse('{"title": "双分支注意力", "text": "未闭合的破损 JSON', 'method'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'NOTE_DISTILL_INVALID_JSON');
      return true;
    },
  );
});

test('notePolishTextToNodes preserves bold, italic, math, blockquote, table, and avoids raw HTML execution', () => {
  const markdown = [
    '## 核心公式与结论',
    '',
    '模型满足 **能量守恒** 且 *收敛快*，内联公式 $E = mc^2$。',
    '',
    '> 引用原文：边界层转捩提前。',
    '',
    '| 方法 | 精度 |',
    '| --- | --- |',
    '| 基线 | 81.2% |',
    '| 本文 | 89.6% |',
    '',
    '$$',
    '\\nabla \\cdot \\mathbf{u} = 0',
    '$$',
    '',
    '<script>alert(1)</script>',
  ].join('\n');

  const nodes = notePolishTextToNodes(markdown);
  const serialized = JSON.stringify(nodes);

  assert.ok(nodes.some((node) => node.type === 'heading'), 'preserves heading');
  assert.ok(nodes.some((node) => node.type === 'blockquote'), 'preserves blockquote');
  assert.ok(nodes.some((node) => node.type === 'table'), 'preserves table');
  assert.match(serialized, /"type":"bold"/, 'preserves bold mark');
  assert.match(serialized, /"type":"italic"/, 'preserves italic mark');
  assert.match(serialized, /inlineMath|E = mc\^2/, 'preserves inline math');
  assert.match(serialized, /blockMath|\\nabla/, 'preserves block math');
  assert.doesNotMatch(serialized, /"type":"html"/, 'never emits executable raw HTML node');
});

// ============================================================================
// 4. [S1] / Legacy [1] Citation Parsing, Code/Math Isolation & Note Anchor Link
// ============================================================================

test('injectCitationLinks parses [S1], legacy [1], grouped [S1, S2] while strictly skipping code & math zones', () => {
  const citations: DocumentChatCitation[] = [
    { id: 'c1', label: '1', sourceType: 'mineru-markdown', previewText: 'Source one', pageIndex: 1, blockId: 'b1' },
    { id: 'c2', label: '2', sourceType: 'mineru-markdown', previewText: 'Source two', pageIndex: 3, blockId: 'b2' },
  ];

  const input = [
    'According to the experiment [S1], latency drops [S1, S2] and matches legacy [2].',
    'Inline code `arr[1]` and `ref[S1]` must stay literal.',
    'Inline math $x_[1] + a[1] + y^{[S1]}$ must stay literal.',
    '```python',
    'val = data[1]  # [S1]',
    '```',
    '$$',
    'A[1] + B[S2] = 0',
    '$$',
  ].join('\n');

  const output = injectCitationLinks(input, citations);

  assert.match(output, /\[1\]\(#cite-1\)/);
  assert.match(output, /\[2\]\(#cite-2\)/);
  assert.ok(output.includes('`arr[1]`'), 'inline code [1] untouched');
  assert.ok(output.includes('`ref[S1]`'), 'inline code [S1] untouched');
  assert.ok(output.includes('$x_[1] + a[1] + y^{[S1]}$'), 'inline math untouched');
  assert.ok(output.includes('val = data[1]  # [S1]'), 'fenced code block untouched');
  assert.ok(output.includes('A[1] + B[S2] = 0'), 'display math block untouched');

  assert.equal(findCitationByHref('#cite-1', citations)?.id, 'c1');
  assert.equal(findCitationByHref('#cite-S2', citations)?.id, 'c2');
});

test('enhanceHtmlFragmentForSandbox renders math to MathML and wires [S1] buttons safely', () => {
  const citations: DocumentChatCitation[] = [
    { id: 'c1', label: '1', sourceType: 'mineru-markdown', previewText: 'Peak drag coefficient', pageIndex: 4, blockId: 'b4' },
  ];
  const html = '<p>Drag follows $C_d = 0.42$ as shown in [S1].</p><pre><code>arr[S1]</code></pre>';
  const enhanced = enhanceHtmlFragmentForSandbox(html, {
    citations,
    renderMath: (latex, displayMode) => `<math display="${displayMode ? 'block' : 'inline'}">${latex}</math>`,
  });

  assert.match(enhanced, /data-pq-cite="1"/);
  assert.match(enhanced, /<math display="inline">C_d = 0\.42<\/math>/, 'inline formula rendered via safe hook');
  assert.match(enhanced, /<code>arr\[S1\]<\/code>/, 'code tag content preserved');
});

test('buildQaNoteContent converts [S1] to clickable noteAnchorLink and buildQaNoteAppendPatch appends cleanly', () => {
  const citations: DocumentChatCitation[] = [
    {
      id: 'c1',
      label: '1',
      sourceType: 'mineru-markdown',
      previewText: 'Noise reduced by 3.5 dB at Mach 0.2',
      pageIndex: 5,
      blockId: 'block-p6-2',
    },
  ];
  const message: DocumentChatMessage = {
    id: 'm2',
    role: 'assistant',
    content: '实验表明噪声降低 3.5 dB [S1]。',
    createdAt: 1700000000000,
    citations,
  };

  const built = buildQaNoteContent({
    content: message.content,
    citations,
    paperId: 'paper-1',
    paperTitle: 'Jet Noise Reduction',
    messageId: message.id,
    createdAt: message.createdAt,
  });

  assert.equal(built.anchors.length, 1);
  const serializedDoc = JSON.stringify(built.contentJson);
  assert.match(serializedDoc, /"type":"noteAnchorLink"/, 'Tiptap JSON contains clickable noteAnchorLink');
  assert.ok(serializedDoc.includes(built.anchors[0].id), 'Tiptap JSON links directly to anchor id');

  const replaced = replaceCitationsWithNoteAnchorLinks(
    'See [S1].',
    new Map([['1', { id: 'anc-99', label: 'P6' }]]),
  );
  assert.equal(replaced, 'See [P6](paperquay://anchor/anc-99).');

  const existingNote: Note = {
    id: 'n1',
    paperId: 'paper-1',
    type: 'standalone',
    pageKind: 'paper-card',
    title: 'Reading Note',
    content: 'Existing body.',
    contentJson: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing body.' }] }],
    },
    aiChatMessageIds: [],
    tags: ['aero'],
    anchors: [],
    color: 'default',
    linkedNoteIds: [],
    linkedPaperIds: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  };

  const appended = buildQaNoteAppendPatch({
    note: existingNote,
    content: message.content,
    citations,
    paperId: 'paper-1',
    paperTitle: 'Jet Noise Reduction',
    messageId: message.id,
    createdAt: message.createdAt,
  });

  assert.ok(appended.patch.content?.startsWith('Existing body.'));
  assert.equal(appended.anchors.length, 1);
  assert.ok(appended.patch.contentJson?.content && appended.patch.contentJson.content.length > 2);
});

// ============================================================================
// 5. thinking_delta Streaming State Machine
// ============================================================================

test('ReaderQaStreamStore tracks thinking_delta lifecycle and persists thinking + duration into session', () => {
  let fakeNow = 1000;
  const store = new ReaderQaStreamStore({
    now: () => fakeNow,
    scheduler: {
      schedule: (cb) => {
        cb();
        return 1;
      },
      cancel: () => undefined,
    },
  });
  let notifications = 0;
  const unsub = store.subscribe('s-1', 'msg-a1', () => {
    notifications += 1;
  });

  store.start('s-1', 'msg-a1');
  fakeNow = 1200;
  store.updateThinking('s-1', 'msg-a1', 'Step 1: inspect equations.');
  let entry = store.getSnapshot('s-1', 'msg-a1');
  assert.equal(entry?.thinking, 'Step 1: inspect equations.');
  assert.equal(entry?.thinkingStartedAt, 1200);
  assert.equal(entry?.thinkingFinishedAt, null);

  fakeNow = 2440;
  store.update('s-1', 'msg-a1', 'Final answer starts here.');
  entry = store.getSnapshot('s-1', 'msg-a1');
  assert.equal(entry?.text, 'Final answer starts here.');
  assert.equal(entry?.thinkingFinishedAt, 2440, 'first answer token freezes thinking end timestamp');
  assert.ok(notifications >= 3);

  const session: DocumentChatSession = {
    id: 's-1',
    title: 'Test',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [],
  };
  const userMsg: DocumentChatMessage = { id: 'u1', role: 'user', content: 'Q', createdAt: 1000 };
  const assistantMsg: DocumentChatMessage = { id: 'msg-a1', role: 'assistant', content: '', createdAt: 1001 };

  const committed = buildStreamedQaSession(session, [userMsg], assistantMsg, 'Final answer.', 2500, {
    thinking: 'Step 1: inspect equations.',
    thinkingDurationMs: 1240,
  });
  const savedAssistant = committed.messages[1];
  assert.equal(savedAssistant.thinking, 'Step 1: inspect equations.');
  assert.equal(savedAssistant.thinkingDurationMs, 1240);

  unsub();
  store.finish('s-1', 'msg-a1');
  assert.equal(store.getSnapshot('s-1', 'msg-a1'), null);
});

// ============================================================================
// 6. Detached Floating Window Keeps Right Sidebar Alive
// ============================================================================

test('Detached floating chat keeps right sidebar mounted for Notes/Translate/Info and only hides docked Chat', () => {
  assert.equal(shouldRenderAssistantSidebar(true), true);
  assert.equal(shouldRenderAssistantSidebar(false), false);

  assert.equal(resolveSidebarEffectivePanel('chat', false), 'chat');
  assert.equal(resolveSidebarEffectivePanel('chat', true), null);
  assert.equal(resolveSidebarEffectivePanel('notes', true), 'notes');
  assert.equal(resolveSidebarEffectivePanel('translate', true), 'translate');
  assert.equal(resolveSidebarEffectivePanel('info', true), 'info');
  assert.equal(resolveSidebarEffectivePanel(null, true), null);
});

// ============================================================================
// 7. Quick Templates (/methods, etc.), Deterministic Directives (@page/@refs/@notes/@annotations), and Markdown Export
// ============================================================================

test('Quick prompt templates ship 5 defaults, support filtering, normalization, and slash command expansion', () => {
  const cmds = DEFAULT_QA_QUICK_TEMPLATES.map((t) => t.command);
  assert.deepEqual(cmds, ['/methods', '/limitations', '/derive', '/compare', '/critique']);

  const expanded = expandQuickTemplateCommand('/methods 请重点看网格分辨率', DEFAULT_QA_QUICK_TEMPLATES);
  assert.equal(expanded.matched?.command, '/methods');
  assert.match(expanded.expanded, /请重点看网格分辨率/);
  assert.ok(expanded.expanded.length > 30);

  const filtered = filterQuickTemplates('/lim', DEFAULT_QA_QUICK_TEMPLATES);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].command, '/limitations');

  const normalized = normalizeQaQuickTemplates([
    { id: 'c1', command: 'custom', label: '自定义', prompt: '提取超参数' },
  ]);
  assert.equal(normalized[0].command, '/custom');
});

test('parseQaDirectives & resolveQaDirectives handle @page N, @page 2-3, @refs, @notes, @annotations', () => {
  const parsed = parseQaDirectives('请结合 @page 2-3 @refs @notes @annotations 总结实验设置');
  assert.equal(parsed.directives.length, 4);
  assert.deepEqual(parsed.directives[0], { kind: 'page', raw: '@page 2-3', pageNumbers: [2, 3] });
  assert.equal(parsed.directives[1].kind, 'refs');
  assert.equal(parsed.directives[2].kind, 'notes');
  assert.equal(parsed.directives[3].kind, 'annotations');
  assert.ok(parsed.cleanedQuestion.includes('总结实验设置'));

  const blocks: PositionedMineruBlock[] = [
    {
      blockId: 'b-p2',
      pageIndex: 1,
      blockIndex: 0,
      type: 'text',
      content: 'Page two experimental setup uses Re = 1e6.',
      bbox: [0, 0, 100, 100],
    },
    {
      blockId: 'b-p3',
      pageIndex: 2,
      blockIndex: 0,
      type: 'text',
      content: 'Page three mesh count is 12M cells.',
      bbox: [0, 0, 100, 100],
    },
    {
      blockId: 'b-refs',
      pageIndex: 8,
      blockIndex: 0,
      type: 'title',
      content: 'References',
      bbox: [0, 0, 100, 50],
    },
    {
      blockId: 'b-ref-1',
      pageIndex: 8,
      blockIndex: 1,
      type: 'text',
      content: '[1] Smith et al., J. Fluid Mech. 2022.',
      bbox: [0, 60, 100, 100],
    },
  ];
  const notes: Note[] = [
    {
      id: 'n1',
      paperId: 'p1',
      type: 'standalone',
      pageKind: 'paper-card',
      title: 'My Note',
      content: 'Key assumption: incompressible flow.',
      aiChatMessageIds: [],
      tags: [],
      anchors: [],
      color: 'default',
      linkedNoteIds: [],
      linkedPaperIds: [],
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  const annotations: PaperAnnotation[] = [
    {
      id: 'a1',
      blockId: 'b-p2',
      blockType: 'text',
      pageIndex: 1,
      bbox: [0, 0, 10, 10],
      quote: 'Re = 1e6',
      note: 'Check Reynolds scaling',
      createdAt: 1,
      updatedAt: 1,
    },
  ];

  const resolved = resolveQaDirectives({
    input: '请总结 @page 2-3 @refs @notes @annotations',
    blocks,
    notes,
    annotations,
    paperWorkspaceId: 'native-library:p1',
    paperItemKey: 'p1',
  });

  assert.equal(resolved.summaryLabels.length, 5);
  assert.match(resolved.injectedContext, /Re = 1e6/);
  assert.match(resolved.injectedContext, /12M cells/);
  assert.match(resolved.injectedContext, /Smith et al\./);
  assert.match(resolved.injectedContext, /incompressible flow/);
  assert.match(resolved.injectedContext, /Check Reynolds scaling/);
});

test('formatQaSessionAsMarkdown exports full conversation with thinking and citations', () => {
  const session: DocumentChatSession = {
    id: 's-export',
    title: '实验方法讨论',
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    messages: [
      { id: 'u1', role: 'user', content: '基线是什么？', createdAt: 1700000000000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '基线为 RANS k-omega 模型 [S1]。',
        thinking: 'Checking section 3...',
        thinkingDurationMs: 800,
        createdAt: 1700000002000,
        citations: [{ id: 'c1', label: '1', sourceType: 'mineru-markdown', previewText: 'Baseline is RANS k-omega.', pageIndex: 2 }],
      },
    ],
  };

  const md = formatQaSessionAsMarkdown(session, 'Rotor Aeroacoustics', 'zh-CN');
  assert.match(md, /^# 实验方法讨论/m);
  assert.match(md, /Rotor Aeroacoustics/);
  assert.match(md, /基线是什么？/);
  assert.match(md, /Checking section 3/);
  assert.match(md, /Baseline is RANS k-omega\./);
});
