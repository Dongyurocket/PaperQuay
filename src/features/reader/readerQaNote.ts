import type { JSONContent } from '@tiptap/core';
import type { Note, NoteAnchor, UpdateNoteRequest } from '../../types/notes';
import type { DocumentChatCitation, QaResearchSkillMeta } from '../../types/reader';
import { getQaResearchSkill } from '../../shared/qaResearchSkills.cjs';
import { parseMarkdownToTiptap } from '../../shared/markdownToTiptap.cjs';
import { collectText } from '../notes/notesTiptap.ts';
import { noteAnchorBlockFromAnchor } from '../notes/noteUtils.ts';
import { replaceCitationsWithNoteAnchorLinks } from './readerQaCitations.ts';

export function buildQaNoteContent(input: {
  content: string;
  citations: DocumentChatCitation[];
  paperId: string;
  paperTitle: string;
  messageId: string;
  createdAt: number;
  researchSkill?: QaResearchSkillMeta;
}): { content: string; contentJson: JSONContent; anchors: NoteAnchor[]; pageKind: NonNullable<Note['pageKind']> } {
  const anchors: NoteAnchor[] = [];
  const anchorByCitationLabel = new Map<string, { id: string; label: string }>();
  const unlocated: string[] = [];

  for (const [index, citation] of input.citations.entries()) {
    const pageIndex = Number.isInteger(citation.pageIndex) && Number(citation.pageIndex) >= 0
      ? citation.pageIndex : null;
    const blockId = typeof citation.blockId === 'string' && citation.blockId.trim() ? citation.blockId.trim() : null;
    if (pageIndex === null && !blockId) {
      unlocated.push(`${citation.label}: ${citation.previewText ?? ''}`.trim());
      continue;
    }
    const anchor: NoteAnchor = {
      id: `qa:${input.messageId}:${index}`,
      paperId: citation.paperId?.trim() || input.paperId,
      label: pageIndex === null ? citation.label : `P${pageIndex + 1}`,
      sourceTitle: citation.paperTitle?.trim() || input.paperTitle,
      excerpt: citation.previewText ?? '',
      source: citation.sourceType === 'pdf-text' ? 'pdf' : 'blocks',
      pageIndex,
      blockId,
      createdAt: input.createdAt,
    };
    anchors.push(anchor);
    const normalizedLabel = citation.label.trim().replace(/^[sS]/, '');
    if (normalizedLabel) {
      anchorByCitationLabel.set(normalizedLabel, { id: anchor.id, label: anchor.label });
    }
  }

  const baseContent = unlocated.length
    ? `${input.content}\n\n## Sources without a location\n\n${unlocated.map((value) => `- ${value}`).join('\n')}`
    : input.content;

  // Replace inline [S1] / [1] markers (outside code/math) with clickable noteAnchorLink references.
  const contentWithAnchorLinks = replaceCitationsWithNoteAnchorLinks(
    baseContent,
    anchorByCitationLabel,
  );
  const document = parseMarkdownToTiptap(contentWithAnchorLinks, { anchors }) as JSONContent;
  return {
    content: baseContent,
    anchors,
    pageKind: getQaResearchSkill(input.researchSkill?.id)?.noteExportPageKind ?? 'qa',
    contentJson: {
      ...document,
      content: [...(document.content ?? []), ...anchors.map(noteAnchorBlockFromAnchor)],
    },
  };
}

/**
 * Appends a QA message block + its anchors to an existing note without modifying existing blocks or anchors.
 */
export function buildQaNoteAppendPatch(input: {
  note: Note;
  content: string;
  citations: DocumentChatCitation[];
  paperId: string;
  paperTitle: string;
  messageId: string;
  createdAt: number;
}): { patch: UpdateNoteRequest; anchors: NoteAnchor[] } {
  const qaPart = buildQaNoteContent({
    content: input.content,
    citations: input.citations,
    paperId: input.paperId,
    paperTitle: input.paperTitle,
    messageId: input.messageId,
    createdAt: input.createdAt,
  });

  const existingJson: JSONContent = input.note.contentJson && typeof input.note.contentJson === 'object'
    ? (input.note.contentJson as JSONContent)
    : (parseMarkdownToTiptap(input.note.content || '', { anchors: input.note.anchors ?? [] }) as JSONContent);

  const existingNodes = Array.isArray(existingJson.content) ? existingJson.content : [];
  const nextNodes: JSONContent[] = [
    ...existingNodes,
    ...(existingNodes.length > 0 ? [{ type: 'horizontalRule' }] : []),
    ...(qaPart.contentJson.content ?? []),
  ];
  const contentJson: JSONContent = { type: 'doc', content: nextNodes };
  const contentText = collectText(contentJson);

  const existingAnchorIds = new Set((input.note.anchors ?? []).map((item) => item.id));
  const mergedAnchors = [
    ...(input.note.anchors ?? []),
    ...qaPart.anchors.filter((item) => !existingAnchorIds.has(item.id)),
  ];

  return {
    anchors: qaPart.anchors,
    patch: {
      content: contentText,
      contentJson,
      contentText,
      anchors: mergedAnchors,
    },
  };
}
