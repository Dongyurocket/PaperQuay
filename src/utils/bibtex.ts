import type { LiteratureAuthor, LiteraturePaper } from '../types/library';

export type BibDialect = 'bibtex' | 'biblatex';

export interface BibtexExportOptions {
  dialect?: BibDialect;
  includeAbstract?: boolean;
  includeKeywords?: boolean;
  /** 强制指定 citation key（批量逐文件导出时保证文件名与条目 key 一致）。 */
  citationKey?: string;
}

const BIBTEX_SPECIAL_CHAR_PATTERN = /[&%$#_{}]/g;

/** 转义 BibTeX 字段值中的特殊字符（不处理已带反斜杠的 LaTeX 命令）。 */
export function escapeBibtexValue(value: string): string {
  return value.replace(BIBTEX_SPECIAL_CHAR_PATTERN, (char) => `\\${char}`);
}

const CITATION_KEY_STOP_WORDS = new Set([
  'a', 'an', 'the', 'on', 'of', 'for', 'and', 'with', 'in', 'to', 'by', 'from', 'at', 'as',
]);

function normalizeAscii(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

function firstSignificantTitleWord(title: string): string {
  const words = normalizeAscii(title).toLowerCase().split(/\s+/).filter(Boolean);

  for (const word of words) {
    if (!CITATION_KEY_STOP_WORDS.has(word)) {
      return word;
    }
  }

  return words[0] ?? '';
}

function authorFamilyName(author: LiteratureAuthor | undefined): string {
  if (!author) {
    return '';
  }

  const family = author.familyName?.trim();

  if (family) {
    return family;
  }

  const parts = author.name.trim().split(/\s+/);
  return parts[parts.length - 1] ?? '';
}

function alphaKeySuffix(index: number): string {
  let n = index;
  let suffix = '';
  while (n >= 0) {
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = Math.floor(n / 26) - 1;
  }
  return suffix;
}

/**
 * 生成 citation key：第一作者姓 + 年份 + 标题首个实词（如 `chen2026electric`）。
 * 冲突时按 b/c/.../z/aa/ab... 追加字母后缀。
 */
export function buildCitationKey(
  paper: LiteraturePaper,
  usedKeys?: Set<string>,
): string {
  const family = normalizeAscii(authorFamilyName(paper.authors[0])).toLowerCase().replace(/\s+/g, '');
  const year = (paper.year ?? '').trim().replace(/[^0-9]/g, '').slice(0, 4);
  const titleWord = firstSignificantTitleWord(paper.title);

  let base = `${family || 'paper'}${year || ''}${titleWord || 'untitled'}`;

  if (!base) {
    base = `paper${paper.id.replace(/[^a-zA-Z0-9]/g, '')}`;
  }

  return claimUniqueCitationKey(base, usedKeys);
}

function claimUniqueCitationKey(base: string, usedKeys?: Set<string>): string {
  if (!usedKeys) {
    return base;
  }

  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }

  let index = 1;
  let candidate = `${base}${alphaKeySuffix(index)}`;
  while (usedKeys.has(candidate)) {
    index += 1;
    candidate = `${base}${alphaKeySuffix(index)}`;
  }

  usedKeys.add(candidate);
  return candidate;
}

const CONFERENCE_PATTERN =
  /conference|proceedings|workshop|symposium|congress|meeting|sig[a-z]+|ieee|acm|cvpr|iccv|eccv|neurips|icml|iclr|acl|emnlp|naacl|aaai|ijcai|kdd|www|chi|uist|interspeech|icassp/i;
const BOOK_PATTERN = /book|monograph|handbook|springer|press\b/i;
const PREPRINT_PATTERN = /arxiv|preprint|biorxiv|medrxiv|ssrn|chemrxiv/i;

/** 由 itemType 或 publication 字段推断 BibTeX entry 类型。 */
export function inferBibtexEntryType(paper: LiteraturePaper): string {
  const itemType = (paper.itemType ?? '').trim().toLowerCase();

  if (itemType === 'book') {
    return 'book';
  }
  if (itemType === 'booksection' || itemType === 'chapter') {
    return 'incollection';
  }
  if (itemType === 'thesis' || itemType === 'dissertation') {
    const text = `${paper.title} ${paper.publication ?? ''}`.toLowerCase();
    return text.includes('master') || text.includes('硕士') ? 'mastersthesis' : 'phdthesis';
  }
  if (itemType === 'report' || itemType === 'techreport') {
    return 'techreport';
  }
  if (itemType === 'conferencepaper' || itemType === 'conference') {
    return 'inproceedings';
  }
  if (itemType === 'journalarticle') {
    return 'article';
  }
  if (itemType === 'preprint') {
    return 'misc';
  }
  if (itemType === 'misc') {
    return 'misc';
  }

  const publication = (paper.publication ?? '').trim();

  if (publication) {
    if (PREPRINT_PATTERN.test(publication)) {
      return 'misc';
    }

    if (CONFERENCE_PATTERN.test(publication)) {
      return 'inproceedings';
    }

    if (BOOK_PATTERN.test(publication)) {
      return 'book';
    }

    return 'article';
  }

  return paper.doi?.trim() ? 'article' : 'misc';
}

function formatAuthors(authors: LiteratureAuthor[]): string {
  return authors
    .map((author) => {
      const name = author.name.trim();

      if (!name) {
        return '';
      }

      const family = author.familyName?.trim();
      const given = author.givenName?.trim();

      if (family) {
        return given ? `${family}, ${given}` : family;
      }

      const parts = name.split(/\s+/);

      if (parts.length === 1) {
        return name;
      }

      return `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}`;
    })
    .filter(Boolean)
    .join(' and ');
}

/** 生成单篇文献的 BibTeX/BibLaTeX 条目。 */
export function paperToBibtexEntry(
  paper: LiteraturePaper,
  options: BibtexExportOptions = {},
  usedKeys?: Set<string>,
): string {
  const dialect: BibDialect = options.dialect ?? 'bibtex';
  const entryType = inferBibtexEntryType(paper);
  const explicitKey = (options.citationKey ?? paper.citationKey ?? '').trim();
  const citationKey = explicitKey
    ? claimUniqueCitationKey(explicitKey, usedKeys)
    : buildCitationKey(paper, usedKeys);
  const fields: Array<[string, string]> = [];

  fields.push(['title', escapeBibtexValue(paper.title.trim())]);

  const authors = formatAuthors(paper.authors);

  if (authors) {
    fields.push(['author', escapeBibtexValue(authors)]);
  }

  const year = (paper.year ?? '').trim().replace(/[^0-9]/g, '').slice(0, 4);

  if (year) {
    fields.push(['year', year]);
  }

  const publication = (paper.publication ?? '').trim();

  if (publication) {
    if (entryType === 'inproceedings' || entryType === 'incollection') {
      fields.push(['booktitle', escapeBibtexValue(publication)]);
    } else if (entryType === 'article') {
      fields.push(['journal', escapeBibtexValue(publication)]);
    } else if (entryType === 'book') {
      fields.push(['publisher', escapeBibtexValue(paper.publisher?.trim() || publication)]);
    } else if (entryType === 'techreport') {
      fields.push(['institution', escapeBibtexValue(paper.institution?.trim() || publication)]);
    } else if (entryType === 'phdthesis' || entryType === 'mastersthesis') {
      fields.push(['school', escapeBibtexValue(paper.institution?.trim() || publication)]);
    } else {
      fields.push(['howpublished', escapeBibtexValue(publication)]);
    }
  }

  // 针对非 publication 覆盖到的出版者与学术机构字段
  const publisher = paper.publisher?.trim();
  if (publisher && (entryType === 'book' || entryType === 'incollection' || entryType === 'misc')) {
    if (!fields.some(([k]) => k === 'publisher')) {
      fields.push(['publisher', escapeBibtexValue(publisher)]);
    }
  }

  const institution = paper.institution?.trim();
  if (institution) {
    if (entryType === 'techreport' && !fields.some(([k]) => k === 'institution')) {
      fields.push(['institution', escapeBibtexValue(institution)]);
    } else if ((entryType === 'phdthesis' || entryType === 'mastersthesis') && !fields.some(([k]) => k === 'school')) {
      fields.push(['school', escapeBibtexValue(institution)]);
    }
  }

  const reportNumber = paper.reportNumber?.trim();
  if (reportNumber) {
    fields.push(['number', escapeBibtexValue(reportNumber)]);
  }

  const volume = paper.volume?.trim();
  if (volume) {
    fields.push(['volume', escapeBibtexValue(volume)]);
  }

  const issue = paper.issue?.trim();
  if (issue && !fields.some(([k]) => k === 'number')) {
    fields.push(['number', escapeBibtexValue(issue)]);
  }

  const pages = paper.pages?.trim();
  if (pages) {
    fields.push(['pages', escapeBibtexValue(pages)]);
  }

  const isbn = paper.isbn?.trim();
  if (isbn) {
    fields.push(['isbn', escapeBibtexValue(isbn)]);
  }

  const issn = paper.issn?.trim();
  if (issn) {
    fields.push(['issn', escapeBibtexValue(issn)]);
  }

  const language = paper.language?.trim();
  if (language) {
    fields.push(['language', escapeBibtexValue(language)]);
  }

  const doi = paper.doi?.trim();

  if (doi) {
    fields.push(['doi', doi]);
  }

  const url = paper.url?.trim();

  if (url) {
    fields.push(['url', url]);
  }

  if (options.includeAbstract !== false && paper.abstractText?.trim()) {
    fields.push(['abstract', escapeBibtexValue(paper.abstractText.trim())]);
  }

  if (options.includeKeywords !== false && paper.keywords.length > 0) {
    fields.push(['keywords', paper.keywords.map((keyword) => escapeBibtexValue(keyword.trim())).filter(Boolean).join(', ')]);
  }

  const titleZh = paper.titleZh?.trim();

  if (titleZh && titleZh !== paper.title.trim()) {
    // BibLaTeX 有规范的 titleaddon 字段；BibTeX 方言放入 note 以兼容旧工具链。
    fields.push([dialect === 'biblatex' ? 'titleaddon' : 'note', escapeBibtexValue(titleZh)]);
  }

  const body = fields.map(([key, value]) => `  ${key} = {${value}}`).join(',\n');

  return `@${entryType}{${citationKey},\n${body}\n}`;
}

/** 批量生成 .bib 文件内容（条目间空行分隔，末尾换行）。 */
export function papersToBibtex(
  papers: LiteraturePaper[],
  options: BibtexExportOptions = {},
): string {
  const usedKeys = new Set<string>();

  return `${papers
    .filter((paper) => paper.title.trim())
    .map((paper) => paperToBibtexEntry(paper, options, usedKeys))
    .join('\n\n')}\n`;
}
