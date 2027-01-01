import type { Note } from '../../types/notes';
import type {
  DocumentChatSession,
  PaperAnnotation,
  PositionedMineruBlock,
  QaQuickPromptTemplate,
  QaResearchSkill,
  RagOutlineTreeNode,
} from '../../types/reader';
import { extractTextFromMineruBlock } from '../../services/mineru.ts';
import { QA_RESEARCH_SKILLS } from '../../shared/qaResearchSkills.cjs';
import {
  formatOutlineNodePageRange,
  matchOutlineNodeByChapterQuery,
  resolveOutlineNodeDisplayPageRange,
  resolveOutlineNodeZeroBasedPageRange,
} from './longDocQaHelpers.ts';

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
  kind: 'page' | 'chapter' | 'refs' | 'notes' | 'annotations';
  raw: string;
  pageNumbers?: number[];
  chapterQuery?: string;
}

export interface ResolvedChapterDirective {
  raw: string;
  query: string;
  nodeId: string;
  title: string;
  /** 0-based page start for RAG filtering */
  pageStart: number | null;
  /** 0-based page end for RAG filtering */
  pageEnd: number | null;
  /** 1-based page start for display */
  displayPageStart: number | null;
  /** 1-based page end for display */
  displayPageEnd: number | null;
  sectionPath: string[];
  sectionPathPrefix: string;
  summaryPreview?: string | null;
  tokenEstimate?: number;
}

export interface QaDirectiveResolution {
  cleanedQuestion: string;
  directives: ParsedQaDirective[];
  injectedContext: string;
  summaryLabels: string[];
  resolvedChapters?: ResolvedChapterDirective[];
}

export interface ParseQaDirectivesOptions {
  contextWindow?: number;
  tokenBudget?: number;
}

const DEFAULT_PAGE_DIRECTIVE_CAP = 5;
const MEDIUM_WINDOW_PAGE_DIRECTIVE_CAP = 12;
const LARGE_WINDOW_PAGE_DIRECTIVE_CAP = 20;
const CONSERVATIVE_TOKENS_PER_PAGE = 900;

/**
 * Elastic page range cap for `@page N-M`:
 * - Default (unknown / <64k window): 5 pages (preserves backward compatibility)
 * - >= 64k window: up to 12 pages
 * - >= 128k window: up to 20 pages
 * Always further bounded when an explicit `tokenBudget` is provided.
 */
export function resolveMaxPageDirectiveSpan(options?: ParseQaDirectivesOptions): number {
  const contextWindow =
    typeof options?.contextWindow === 'number' &&
    Number.isFinite(options.contextWindow) &&
    options.contextWindow > 0
      ? Math.trunc(options.contextWindow)
      : null;
  const tokenBudget =
    typeof options?.tokenBudget === 'number' &&
    Number.isFinite(options.tokenBudget) &&
    options.tokenBudget > 0
      ? Math.trunc(options.tokenBudget)
      : null;

  let windowCap = DEFAULT_PAGE_DIRECTIVE_CAP;
  if (contextWindow !== null) {
    if (contextWindow >= 128_000) {
      windowCap = LARGE_WINDOW_PAGE_DIRECTIVE_CAP;
    } else if (contextWindow >= 64_000) {
      windowCap = MEDIUM_WINDOW_PAGE_DIRECTIVE_CAP;
    }
  } else if (tokenBudget !== null) {
    if (tokenBudget >= 80_000) {
      windowCap = LARGE_WINDOW_PAGE_DIRECTIVE_CAP;
    } else if (tokenBudget >= 40_000) {
      windowCap = MEDIUM_WINDOW_PAGE_DIRECTIVE_CAP;
    }
  }

  if (tokenBudget !== null) {
    const budgetCap = Math.max(
      1,
      Math.floor((tokenBudget * 0.6) / CONSERVATIVE_TOKENS_PER_PAGE),
    );
    return Math.min(windowCap, budgetCap);
  }

  return windowCap;
}

const DIRECTIVE_PATTERN =
  /@(?:page|p)\s*(\d+(?:\s*[-–—]\s*\d+)?)|@(?:chapter|section|章)\s*(?:"([^"]+)"|'([^']+)'|“([^”]+)”|「([^」]+)」|([^\s@，。；！？,;:!?]+))|@(refs|references|notes|annotations)\b/gi;

/**
 * Extracts deterministic `@page N` (or `@page N-M`), `@chapter <query/number>`
 * (`@section` / `@章`), `@refs`, `@notes`, `@annotations` directives from user input.
 */
export function parseQaDirectives(
  input: string,
  options?: ParseQaDirectivesOptions,
): {
  directives: ParsedQaDirective[];
  cleanedQuestion: string;
} {
  const directives: ParsedQaDirective[] = [];
  const source = String(input ?? '');
  const maxPageSpan = resolveMaxPageDirectiveSpan(options);

  let match: RegExpExecArray | null;
  DIRECTIVE_PATTERN.lastIndex = 0;
  while ((match = DIRECTIVE_PATTERN.exec(source)) !== null) {
    const raw = match[0];
    if (match[1]) {
      const rangeParts = match[1].split(/\s*[-–—]\s*/).map((part) => Number.parseInt(part, 10));
      const start = rangeParts[0];
      const end = rangeParts[1] ?? start;
      if (Number.isFinite(start) && start >= 1) {
        const clampedEnd =
          Number.isFinite(end) && end >= start
            ? Math.min(start + maxPageSpan - 1, end)
            : start;
        const pageNumbers: number[] = [];
        for (let p = start; p <= clampedEnd; p += 1) {
          pageNumbers.push(p);
        }
        directives.push({ kind: 'page', raw, pageNumbers });
      }
      continue;
    }

    const chapterQuery = (match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? '').trim();
    if (chapterQuery) {
      directives.push({ kind: 'chapter', raw, chapterQuery });
      continue;
    }

    const keyword = (match[7] ?? '').toLowerCase();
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

const blocksByPageIndexCache = new WeakMap<
  readonly PositionedMineruBlock[],
  Map<number, PositionedMineruBlock[]>
>();

function getBlocksByPageIndex(
  blocks: readonly PositionedMineruBlock[],
  provided?: ReadonlyMap<number, readonly PositionedMineruBlock[]>,
): ReadonlyMap<number, readonly PositionedMineruBlock[]> {
  if (provided) {
    return provided;
  }
  const cached = blocksByPageIndexCache.get(blocks);
  if (cached) {
    return cached;
  }
  const map = new Map<number, PositionedMineruBlock[]>();
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    let pageBlocks = map.get(block.pageIndex);
    if (!pageBlocks) {
      pageBlocks = [];
      map.set(block.pageIndex, pageBlocks);
    }
    pageBlocks.push(block);
  }
  blocksByPageIndexCache.set(blocks, map);
  return map;
}

function extractPageTextFromBlocks(
  blocksByPage: ReadonlyMap<number, readonly PositionedMineruBlock[]>,
  pageNumber: number,
): string {
  const pageIndex = pageNumber - 1;
  const pageBlocks = blocksByPage.get(pageIndex);
  if (!pageBlocks || pageBlocks.length === 0) {
    return '';
  }
  const matched: string[] = [];
  for (let i = 0; i < pageBlocks.length; i += 1) {
    const text = extractTextFromMineruBlock(pageBlocks[i]).trim();
    if (text) {
      matched.push(text);
    }
  }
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
  blocksByPage?: ReadonlyMap<number, readonly PositionedMineruBlock[]>;
  pdfDocumentText?: string;
  notes?: Note[];
  annotations?: PaperAnnotation[];
  outlineNodes?: RagOutlineTreeNode[];
  contextWindow?: number;
  tokenBudget?: number;
  paperWorkspaceId: string;
  paperItemKey?: string;
}): QaDirectiveResolution {
  const { directives, cleanedQuestion } = parseQaDirectives(options.input, {
    contextWindow: options.contextWindow,
    tokenBudget: options.tokenBudget,
  });
  if (directives.length === 0) {
    return {
      cleanedQuestion,
      directives: [],
      injectedContext: '',
      summaryLabels: [],
      resolvedChapters: [],
    };
  }

  let resolvedBlocksByPage: ReadonlyMap<number, readonly PositionedMineruBlock[]> | null = null;
  const getPageMap = () => {
    if (!resolvedBlocksByPage) {
      resolvedBlocksByPage = getBlocksByPageIndex(options.blocks, options.blocksByPage);
    }
    return resolvedBlocksByPage;
  };

  const sections: string[] = [];
  const summaryLabels: string[] = [];
  const resolvedChapters: ResolvedChapterDirective[] = [];
  const seenPages = new Set<number>();
  const seenChapterNodeIds = new Set<string>();

  for (const directive of directives) {
    if (directive.kind === 'page' && directive.pageNumbers) {
      const pageMap = getPageMap();
      for (const pageNumber of directive.pageNumbers) {
        if (seenPages.has(pageNumber)) continue;
        seenPages.add(pageNumber);
        const text =
          extractPageTextFromBlocks(pageMap, pageNumber) ||
          extractPageTextFromPdfDocument(options.pdfDocumentText ?? '', pageNumber);
        if (text) {
          sections.push(`## Direct Context: Page ${pageNumber}\n${text.slice(0, 6_000)}`);
          summaryLabels.push(`@page ${pageNumber}`);
        } else {
          sections.push(`## Direct Context: Page ${pageNumber}\n[No text available on Page ${pageNumber}]`);
          summaryLabels.push(`@page ${pageNumber}`);
        }
      }
    } else if (directive.kind === 'chapter' && directive.chapterQuery) {
      const matchedNode = matchOutlineNodeByChapterQuery(options.outlineNodes, directive.chapterQuery);
      if (matchedNode) {
        if (seenChapterNodeIds.has(matchedNode.nodeId)) continue;
        seenChapterNodeIds.add(matchedNode.nodeId);
        const displayRange = resolveOutlineNodeDisplayPageRange(matchedNode);
        const zeroRange = resolveOutlineNodeZeroBasedPageRange(matchedNode);
        const pageRangeLabel = formatOutlineNodePageRange(matchedNode);
        const sectionPath = (matchedNode.sectionPath ?? []).filter(Boolean);
        const sectionPathPrefix =
          sectionPath.length > 0 ? sectionPath.join(' > ') : matchedNode.title;
        const summaryBody = (matchedNode.summaryText || matchedNode.summaryPreview || '').trim();

        resolvedChapters.push({
          raw: directive.raw,
          query: directive.chapterQuery,
          nodeId: matchedNode.nodeId,
          title: matchedNode.title,
          pageStart: zeroRange?.pageStart ?? null,
          pageEnd: zeroRange?.pageEnd ?? null,
          displayPageStart: displayRange?.startPage ?? null,
          displayPageEnd: displayRange?.endPage ?? null,
          sectionPath,
          sectionPathPrefix,
          summaryPreview: matchedNode.summaryPreview ?? (summaryBody ? summaryBody.slice(0, 240) : null),
          tokenEstimate: matchedNode.tokenEstimate,
        });

        const chapterParts: string[] = [];
        if (summaryBody) {
          chapterParts.push(`Summary: ${summaryBody}`);
        }
        if (displayRange) {
          const pageMap = getPageMap();
          const maxSamplePages = Math.min(displayRange.endPage, displayRange.startPage + 3);
          const pageSnippets: string[] = [];
          for (let p = displayRange.startPage; p <= maxSamplePages; p += 1) {
            const pageText =
              extractPageTextFromBlocks(pageMap, p) ||
              extractPageTextFromPdfDocument(options.pdfDocumentText ?? '', p);
            if (pageText) {
              pageSnippets.push(`### Page ${p}\n${pageText.slice(0, 3_000)}`);
            }
          }
          if (pageSnippets.length > 0) {
            chapterParts.push(pageSnippets.join('\n\n').slice(0, 10_000));
          }
        }
        const headingSuffix = pageRangeLabel ? ` (${pageRangeLabel})` : '';
        sections.push(
          `## Direct Context: Chapter ${matchedNode.title}${headingSuffix}\n` +
            `Node ID: ${matchedNode.nodeId} | Section Path: ${sectionPathPrefix}\n` +
            (chapterParts.length > 0
              ? chapterParts.join('\n\n')
              : '[Chapter range pinned for targeted retrieval]'),
        );
        summaryLabels.push(`@chapter ${matchedNode.title}`);
      } else {
        sections.push(
          `## Direct Context: Chapter ${directive.chapterQuery}\n` +
            `[No matching chapter "${directive.chapterQuery}" was found in the document outline]`,
        );
        summaryLabels.push(`@chapter ${directive.chapterQuery}`);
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
    resolvedChapters,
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
