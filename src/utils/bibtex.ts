import type { LiteraturePaper } from '../types/library';
import {
  CITATION_FORMATS,
  buildCitationKey as buildCitationKeyCore,
  escapeBibtexValue as escapeBibtexValueCore,
  formatApa7 as formatApa7Core,
  formatApa7Entry as formatApa7EntryCore,
  formatBibtex as formatBibtexCore,
  formatCitations as formatCitationsCore,
  formatCslJson as formatCslJsonCore,
  formatCslJsonText as formatCslJsonTextCore,
  formatGbt7714 as formatGbt7714Core,
  formatGbt7714Entry as formatGbt7714EntryCore,
  formatIeee as formatIeeeCore,
  formatIeeeEntry as formatIeeeEntryCore,
  formatLatexCite as formatLatexCiteCore,
  formatRis as formatRisCore,
  inferBibtexEntryType as inferBibtexEntryTypeCore,
  isSupportedCitationFormat,
  normalizeCitationFormat,
  paperToBibtexEntry as paperToBibtexEntryCore,
  resolveCitationKey as resolveCitationKeyCore,
  resolvePaperCitationKeys as resolvePaperCitationKeysCore,
  type BibDialect,
  type BibtexExportOptions,
  type CitationFormat,
  type CitationFormatOptions,
  type FormattedCitationsResult,
} from '../shared/citationFormat.cjs';

export {
  CITATION_FORMATS,
  isSupportedCitationFormat,
  normalizeCitationFormat,
};

export type {
  BibDialect,
  BibtexExportOptions,
  CitationFormat,
  CitationFormatOptions,
  FormattedCitationsResult,
};

/** 转义 BibTeX 字段值中的特殊字符（不处理已带反斜杠的 LaTeX 命令）。 */
export function escapeBibtexValue(value: string): string {
  return escapeBibtexValueCore(value);
}

/**
 * 生成 citation key：第一作者姓 + 年份 + 标题首个实词（如 `chen2026electric`）；
 * 中文/CJK 作者与标题自动转为拼音姓氏与拼音首字母/稳定短码（如 `zhang2025dxywrj`）。
 * 冲突时按 b/c/.../z/aa/ab... 追加字母后缀。
 */
export function buildCitationKey(
  paper: LiteraturePaper,
  usedKeys?: Set<string>,
): string {
  return buildCitationKeyCore(paper, usedKeys);
}

export function resolveCitationKey(
  paper: LiteraturePaper,
  options?: { citationKey?: string },
  usedKeys?: Set<string>,
): string {
  return resolveCitationKeyCore(paper, options, usedKeys);
}

export function resolvePaperCitationKeys(papers: LiteraturePaper[]): string[] {
  return resolvePaperCitationKeysCore(papers);
}

/** 由 itemType 或 publication 字段推断 BibTeX entry 类型。 */
export function inferBibtexEntryType(paper: LiteraturePaper): string {
  return inferBibtexEntryTypeCore(paper);
}

/** 生成单篇文献的 BibTeX/BibLaTeX 条目。 */
export function paperToBibtexEntry(
  paper: LiteraturePaper,
  options: BibtexExportOptions = {},
  usedKeys?: Set<string>,
): string {
  return paperToBibtexEntryCore(paper, options, usedKeys);
}

/** 批量生成 .bib 文件内容（条目间空行分隔，末尾换行）。 */
export function papersToBibtex(
  papers: LiteraturePaper[],
  options: BibtexExportOptions = {},
): string {
  return formatBibtexCore(papers, options);
}

export function formatBibtex(
  papers: LiteraturePaper[],
  options: BibtexExportOptions = {},
): string {
  return formatBibtexCore(papers, options);
}

export function formatRis(
  papers: LiteraturePaper[],
  options: { includeAbstract?: boolean; includeKeywords?: boolean } = {},
): string {
  return formatRisCore(papers, options);
}

export function formatCslJson(
  papers: LiteraturePaper[],
  options: { includeAbstract?: boolean; includeKeywords?: boolean } = {},
): Array<Record<string, unknown>> {
  return formatCslJsonCore(papers, options);
}

export function formatCslJsonText(
  papers: LiteraturePaper[],
  options: { includeAbstract?: boolean; includeKeywords?: boolean } = {},
): string {
  return formatCslJsonTextCore(papers, options);
}

export function formatGbt7714Entry(paper: LiteraturePaper | undefined, fallbackLabel = ''): string {
  return formatGbt7714EntryCore(paper, fallbackLabel);
}

export function formatGbt7714(
  papers: LiteraturePaper[],
  options: { numbered?: boolean } = {},
): string {
  return formatGbt7714Core(papers, options);
}

export function formatApa7Entry(paper: LiteraturePaper | undefined, fallbackLabel = ''): string {
  return formatApa7EntryCore(paper, fallbackLabel);
}

export function formatApa7(
  papers: LiteraturePaper[],
  options: { numbered?: boolean } = {},
): string {
  return formatApa7Core(papers, options);
}

export function formatIeeeEntry(paper: LiteraturePaper | undefined, fallbackLabel = ''): string {
  return formatIeeeEntryCore(paper, fallbackLabel);
}

export function formatIeee(
  papers: LiteraturePaper[],
  options: { numbered?: boolean } = {},
): string {
  return formatIeeeCore(papers, options);
}

export function formatLatexCite(
  papers: LiteraturePaper[],
  options: { command?: string } = {},
): string {
  return formatLatexCiteCore(papers, options);
}

export function formatCitations(
  papers: LiteraturePaper[],
  format: CitationFormat = 'bibtex',
  options: CitationFormatOptions = {},
): FormattedCitationsResult {
  return formatCitationsCore(papers, format, options);
}
