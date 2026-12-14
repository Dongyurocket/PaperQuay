import type { Note } from '../../types/notes';
import type {
  DocumentChatSession,
  PaperAnnotation,
  PositionedMineruBlock,
  QaQuickPromptTemplate,
  QaResearchSkill,
} from '../../types/reader';
import { extractTextFromMineruBlock } from '../../services/mineru.ts';
import { QA_RESEARCH_SKILLS } from '../../shared/qaResearchSkills.cjs';

export { parseQaResearchSkillCommand, findQaResearchSkillBySlashCommand } from '../../shared/qaResearchSkills.cjs';

export function filterQaResearchSkills(input: string, customSkills: QaResearchSkill[] = []) {
  const trimmed = input.trimStart().toLowerCase();
  if (!trimmed.startsWith('/') || /\s/.test(trimmed)) return [];
  const keyword = trimmed.slice(1);
  return [...QA_RESEARCH_SKILLS, ...customSkills].filter((skill) =>
    skill.command.startsWith(trimmed) ||
    skill.label.toLowerCase().includes(keyword) ||
    skill.labelEn.toLowerCase().includes(keyword) ||
    (skill.summary ?? '').toLowerCase().includes(keyword) ||
    (skill.summaryEn ?? '').toLowerCase().includes(keyword),
  );
}

export interface ParsedQaDirective {
  kind: 'page' | 'refs' | 'notes' | 'annotations';
  raw: string;
  pageNumbers?: number[];
}

export interface QaDirectiveResolution {
  cleanedQuestion: string;
  directives: ParsedQaDirective[];
  injectedContext: string;
  summaryLabels: string[];
}

const DIRECTIVE_PATTERN = /@(?:page|p)\s*(\d+(?:\s*[-–—]\s*\d+)?)|@(refs|references|notes|annotations)\b/gi;

/**
 * Extracts deterministic `@page N` (or `@page N-M`), `@refs`, `@notes`, `@annotations`
 * directives from user input.
 */
export function parseQaDirectives(input: string): {
  directives: ParsedQaDirective[];
  cleanedQuestion: string;
} {
  const directives: ParsedQaDirective[] = [];
  const source = String(input ?? '');

  let match: RegExpExecArray | null;
  DIRECTIVE_PATTERN.lastIndex = 0;
  while ((match = DIRECTIVE_PATTERN.exec(source)) !== null) {
    const raw = match[0];
    if (match[1]) {
      const rangeParts = match[1].split(/\s*[-–—]\s*/).map((part) => Number.parseInt(part, 10));
      const start = rangeParts[0];
      const end = rangeParts[1] ?? start;
      if (Number.isFinite(start) && start >= 1) {
        const clampedEnd = Number.isFinite(end) && end >= start ? Math.min(start + 4, end) : start;
        const pageNumbers: number[] = [];
        for (let p = start; p <= clampedEnd; p += 1) {
          pageNumbers.push(p);
        }
        directives.push({ kind: 'page', raw, pageNumbers });
      }
      continue;
    }

    const keyword = (match[2] ?? '').toLowerCase();
    if (keyword === 'refs' || keyword === 'references') {
      if (!directives.some((item) => item.kind === 'refs')) {
        directives.push({ kind: 'refs', raw });
      }
    } else if (keyword === 'notes') {
      if (!directives.some((item) => item.kind === 'notes')) {
        directives.push({ kind: 'notes', raw });
      }
    } else if (keyword === 'annotations') {
      if (!directives.some((item) => item.kind === 'annotations')) {
        directives.push({ kind: 'annotations', raw });
      }
    }
  }

  return {
    directives,
    cleanedQuestion: source.trim(),
  };
}

function extractPageTextFromPdfDocument(pdfDocumentText: string, pageNumber: number): string {
  if (!pdfDocumentText.trim()) return '';
  const marker = new RegExp(`^#\\s+Page\\s+${pageNumber}\\s*$`, 'im');
  const match = marker.exec(pdfDocumentText);
  if (!match || match.index === undefined) return '';
  const bodyStart = match.index + match[0].length;
  const rest = pdfDocumentText.slice(bodyStart);
  const nextPage = rest.search(/^#\s+Page\s+\d+\s*$/im);
  return (nextPage >= 0 ? rest.slice(0, nextPage) : rest).trim();
}

function extractPageTextFromBlocks(blocks: PositionedMineruBlock[], pageNumber: number): string {
  const pageIndex = pageNumber - 1;
  const matched = blocks
    .filter((block) => block.pageIndex === pageIndex)
    .map((block) => extractTextFromMineruBlock(block).trim())
    .filter(Boolean);
  return matched.join('\n\n');
}

function extractReferencesText(blocks: PositionedMineruBlock[], pdfDocumentText: string): string {
  if (blocks.length > 0) {
    const refHeadingIdx = blocks.findIndex((block) => {
      const text = extractTextFromMineruBlock(block).trim();
      return /^(?:#{1,4}\s*)?(?:references|bibliography|参考文献)\s*$/i.test(text);
    });
    if (refHeadingIdx >= 0) {
      const refBlocks = blocks
        .slice(refHeadingIdx)
        .map((block) => extractTextFromMineruBlock(block).trim())
        .filter(Boolean);
      if (refBlocks.length > 0) {
        return refBlocks.join('\n').slice(0, 12_000);
      }
    }
  }

  if (pdfDocumentText.trim()) {
    const refMatch = pdfDocumentText.match(/(?:^|\n)\s*(?:References|Bibliography|参考文献)\s*\n([\s\S]{40,12000})/i);
    if (refMatch) {
      return refMatch[0].trim().slice(0, 12_000);
    }
  }

  return '';
}

function extractNotesContext(notes: Note[], paperWorkspaceId: string, paperItemKey?: string): string {
  const matching = notes.filter((note) => {
    const pid = (note.paperId ?? '').trim();
    if (pid && (pid === paperWorkspaceId || (paperItemKey && pid === paperItemKey))) {
      return true;
    }
    return (note.anchors ?? []).some(
      (anchor) => anchor.paperId === paperWorkspaceId || (paperItemKey && anchor.paperId === paperItemKey),
    );
  });

  if (matching.length === 0) return '';

  return matching
    .slice(0, 10)
    .map((note, idx) => {
      const title = note.title?.trim() || `Note ${idx + 1}`;
      const body = (note.contentText || note.content || '').trim().slice(0, 1200);
      return `### Note ${idx + 1}: ${title}\n${body}`;
    })
    .join('\n\n')
    .slice(0, 10_000);
}

function extractAnnotationsContext(annotations: PaperAnnotation[]): string {
  if (annotations.length === 0) return '';
  return annotations
    .slice(0, 20)
    .map((ann, idx) => {
      const page = `Page ${ann.pageIndex + 1}`;
      const quote = ann.quote?.trim() ? `Quote: "${ann.quote.trim().slice(0, 300)}"` : '';
      const comment = ann.note?.trim() ? `Annotation: ${ann.note.trim().slice(0, 400)}` : '';
      return `- [${idx + 1}] (${page}, block ${ann.blockId}) ${[quote, comment].filter(Boolean).join(' | ')}`;
    })
    .join('\n')
    .slice(0, 8_000);
}

export function resolveQaDirectives(options: {
  input: string;
  blocks: PositionedMineruBlock[];
  pdfDocumentText?: string;
  notes?: Note[];
  annotations?: PaperAnnotation[];
  paperWorkspaceId: string;
  paperItemKey?: string;
}): QaDirectiveResolution {
  const { directives, cleanedQuestion } = parseQaDirectives(options.input);
  if (directives.length === 0) {
    return {
      cleanedQuestion,
      directives: [],
      injectedContext: '',
      summaryLabels: [],
    };
  }

  const sections: string[] = [];
  const summaryLabels: string[] = [];
  const seenPages = new Set<number>();

  for (const directive of directives) {
    if (directive.kind === 'page' && directive.pageNumbers) {
      for (const pageNumber of directive.pageNumbers) {
        if (seenPages.has(pageNumber)) continue;
        seenPages.add(pageNumber);
        const text =
          extractPageTextFromBlocks(options.blocks, pageNumber) ||
          extractPageTextFromPdfDocument(options.pdfDocumentText ?? '', pageNumber);
        if (text) {
          sections.push(`## Direct Context: Page ${pageNumber}\n${text.slice(0, 6_000)}`);
          summaryLabels.push(`@page ${pageNumber}`);
        } else {
          sections.push(`## Direct Context: Page ${pageNumber}\n[No text available on Page ${pageNumber}]`);
          summaryLabels.push(`@page ${pageNumber}`);
        }
      }
    } else if (directive.kind === 'refs') {
      const refsText = extractReferencesText(options.blocks, options.pdfDocumentText ?? '');
      sections.push(
        refsText
          ? `## Direct Context: Paper References\n${refsText}`
          : '## Direct Context: Paper References\n[References section was not detected in this paper]',
      );
      summaryLabels.push('@refs');
    } else if (directive.kind === 'notes') {
      const notesText = extractNotesContext(
        options.notes ?? [],
        options.paperWorkspaceId,
        options.paperItemKey,
      );
      sections.push(
        notesText
          ? `## Direct Context: Current Paper Notes\n${notesText}`
          : '## Direct Context: Current Paper Notes\n[No notes associated with this paper yet]',
      );
      summaryLabels.push('@notes');
    } else if (directive.kind === 'annotations') {
      const annText = extractAnnotationsContext(options.annotations ?? []);
      sections.push(
        annText
          ? `## Direct Context: Current Paper Annotations\n${annText}`
          : '## Direct Context: Current Paper Annotations\n[No annotations on this paper yet]',
      );
      summaryLabels.push('@annotations');
    }
  }

  return {
    cleanedQuestion,
    directives,
    injectedContext: sections.join('\n\n'),
    summaryLabels,
  };
}

/**
 * Expands a leading `/command` quick template (e.g. `/methods` or `/compare focus on Table 2`).
 */
export function expandQuickTemplateCommand(
  input: string,
  templates: QaQuickPromptTemplate[],
): { matched: QaQuickPromptTemplate | null; expanded: string } {
  const trimmed = String(input ?? '').trim();
  if (!trimmed.startsWith('/')) {
    return { matched: null, expanded: input };
  }

  const match = trimmed.match(/^(\/\S+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return { matched: null, expanded: input };
  }

  const command = match[1].toLowerCase();
  const extra = (match[2] ?? '').trim();
  const template = templates.find((item) => item.command.trim().toLowerCase() === command);
  if (!template) {
    return { matched: null, expanded: input };
  }

  return {
    matched: template,
    expanded: extra ? `${template.prompt}\n\n${extra}` : template.prompt,
  };
}

export function filterQuickTemplates(
  input: string,
  templates: QaQuickPromptTemplate[],
): QaQuickPromptTemplate[] {
  const trimmed = String(input ?? '').trimStart();
  if (!trimmed.startsWith('/')) return [];
  // Only show autocomplete while user is typing the first slash token
  if (/\s/.test(trimmed)) return [];
  const query = trimmed.toLowerCase();
  return templates.filter(
    (tpl) =>
      tpl.command.toLowerCase().startsWith(query) ||
      tpl.label.toLowerCase().includes(query.slice(1)),
  );
}

/**
 * Exports a full QA chat session to clean, archival Markdown.
 */
export function formatQaSessionAsMarkdown(
  session: DocumentChatSession,
  paperTitle: string,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  const isEn = locale === 'en-US';
  const headerLines = [
    `# ${session.title || (isEn ? 'Document Chat' : '文档问答')}`,
    '',
    `- ${isEn ? 'Paper' : '文献'}: ${paperTitle || (isEn ? 'Untitled' : '未命名文献')}`,
    `- ${isEn ? 'Updated' : '更新时间'}: ${new Date(session.updatedAt || Date.now()).toLocaleString(locale)}`,
    `- ${isEn ? 'Messages' : '消息数'}: ${session.messages.length}`,
  ];

  const turnBlocks = session.messages.map((message, index) => {
    const roleLabel = message.role === 'user'
      ? (isEn ? 'User' : '用户')
      : `${isEn ? 'Assistant' : '助手'}${message.modelLabel ? ` (${message.modelLabel})` : ''}`;
    const timeLabel = new Date(message.createdAt).toLocaleString(locale);
    const parts = [`## ${index + 1}. ${roleLabel} · ${timeLabel}`];

    if (message.thinking?.trim()) {
      parts.push(
        `<details>\n<summary>${isEn ? 'Thinking process' : '思考过程'}</summary>\n\n${message.thinking.trim()}\n\n</details>`,
      );
    }

    parts.push(message.content.trim());

    if (message.citations && message.citations.length > 0) {
      const citationLines = message.citations.map((citation) => {
        const loc = citation.pageIndex !== null && citation.pageIndex !== undefined
          ? `P${citation.pageIndex + 1}`
          : citation.sourceType;
        const paper = citation.paperTitle ? `${citation.paperTitle} · ` : '';
        const preview = citation.previewText ? ` — ${citation.previewText.replace(/\s+/g, ' ').slice(0, 140)}` : '';
        return `- [S${citation.label}] ${paper}${loc}${preview}`;
      });
      parts.push(`**${isEn ? 'Sources' : '引用来源'}**\n\n${citationLines.join('\n')}`);
    }

    return parts.join('\n\n');
  });

  return [...headerLines, '', '---', '', ...turnBlocks].join('\n');
}
