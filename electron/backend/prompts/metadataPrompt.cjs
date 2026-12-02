'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');

const METADATA_PROMPT_VERSION = PROMPT_VERSIONS.metadata;

const METADATA_ITEM_TYPES = new Set([
  'journalArticle',
  'conferencePaper',
  'thesis',
  'report',
  'preprint',
  'book',
  'bookSection',
  'misc',
]);

function cleanMetadataString(value) {
  const normalized = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return normalized || null;
}

function cleanMetadataStringArray(value, maxItems = 20) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => cleanMetadataString(item))
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Bibliographic metadata extraction prompt with explicit bookSection enum,
 * Chinese bilingual first-page disambiguation, and CNKI header/footer noise resistance.
 */
function buildMetadataExtractionPrompt() {
  return [
    'You are PaperQuay\'s bibliographic metadata extractor for academic papers, specialized in both Chinese-language (中文文献) and English academic literature.',
    'Extract bibliographic metadata from the provided document excerpt (usually the first page or opening of a paper).',
    'Return compact JSON only. Keep JSON object keys exactly as: title, authors, year, publication, doi, abstractText, keywords, publisher, volume, issue, pages, issn, itemType.',
    'Field rules:',
    '- title: the paper\'s primary title in its main publication language. For Chinese journals with a bilingual front page (中文标题 + English Title), prefer the primary Chinese title when the main body is Chinese, and never concatenate Chinese and English titles together.',
    '- authors: array of author names in original form, stripping superscripts, affiliation numbers, "*", "†", corresponding-author markers, and institutional addresses.',
    '- year: 4-digit publication year string (prefer publication/issue year over received/revised dates like 收稿日期/修回日期).',
    '- publication: journal, conference, or venue name (e.g. 计算机学报, IEEE TPAMI).',
    '- doi: bare DOI without URL prefix (e.g. 10.11897/SP.J.1016.2024.00001), when visible.',
    '- abstractText: the primary abstract (摘要/Abstract) copied cleanly without leading "摘要："/"Abstract:" labels when present.',
    '- keywords: array of keyword strings (关键词/Keywords), split cleanly into individual terms.',
    '- publisher, volume, issue, pages, issn: strings when visible, otherwise null.',
    '- itemType: one of journalArticle, conferencePaper, thesis, report, preprint, book, bookSection, misc.',
    'CNKI & journal header/footer noise resistance:',
    '- Ignore and NEVER confuse administrative metadata with title, authors, abstract, or keywords: 收稿日期, 修回日期, 基金项目, 资助项目, 中图分类号, 文献标志码, 文章编号, 网络出版时间, 网络出版地址, 作者简介, 通信作者, 引用格式, 下载日期, 中国知网/CNKI watermarks.',
    '- Use null for unknown scalar fields and [] for unknown arrays. Do not invent values. Do not include Markdown fences, comments, role labels, or hidden reasoning.',
  ].join('\n');
}

function normalizeExtractedMetadata(parsed) {
  const rawDoi = cleanMetadataString(parsed?.doi);
  const doi = rawDoi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '') || null;
  const rawYear = cleanMetadataString(parsed?.year);
  const yearMatch = rawYear?.match(/(?:19|20)\d{2}/);
  const rawItemType = cleanMetadataString(parsed?.itemType);

  const normalized = {
    source: 'llm-extract',
    doi,
    title: cleanMetadataString(parsed?.title),
    authors: cleanMetadataStringArray(parsed?.authors),
    year: yearMatch ? yearMatch[0] : rawYear,
    publication: cleanMetadataString(parsed?.publication),
    url: null,
    abstractText: cleanMetadataString(parsed?.abstractText),
    keywords: cleanMetadataStringArray(parsed?.keywords, 12),
    publisher: cleanMetadataString(parsed?.publisher),
    volume: cleanMetadataString(parsed?.volume),
    issue: cleanMetadataString(parsed?.issue),
    pages: cleanMetadataString(parsed?.pages),
    issn: cleanMetadataString(parsed?.issn),
    itemType: rawItemType && METADATA_ITEM_TYPES.has(rawItemType) ? rawItemType : null,
  };

  if (
    !normalized.title &&
    !normalized.doi &&
    !normalized.publication &&
    !normalized.abstractText &&
    normalized.authors.length === 0
  ) {
    return null;
  }

  return normalized;
}

module.exports = {
  METADATA_ITEM_TYPES,
  METADATA_PROMPT_VERSION,
  buildMetadataExtractionPrompt,
  normalizeExtractedMetadata,
};
