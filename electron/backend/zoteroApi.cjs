const path = require('node:path');
const { cleanString, safeFileName } = require('./utils.cjs');
const {
  DEFAULT_JSON_MAX_BYTES,
  DEFAULT_JSON_TIMEOUT_MS,
  downloadUrlToFile,
  fetchJsonLimited,
  resolveLimit,
} = require('./httpIO.cjs');

const ZOTERO_API_BASE = 'https://api.zotero.org';

function zoteroHeaders(apiKey) {
  const trimmed = cleanString(apiKey);
  if (!trimmed) throw new Error('Zotero API key cannot be empty');

  return {
    Accept: 'application/json',
    'Zotero-API-Key': trimmed,
    'Zotero-API-Version': '3',
  };
}

function creatorName(creator) {
  if (creator?.name) return cleanString(creator.name);
  return [creator?.firstName, creator?.lastName].map(cleanString).filter(Boolean).join(' ');
}

function creatorSummary(creators) {
  const names = (creators ?? []).map(creatorName).filter(Boolean);
  if (names.length === 0) return '';
  if (names.length <= 2) return names.join(', ');
  return `${names[0]} et al.`;
}

function creatorDetails(creators) {
  return (creators ?? [])
    .map((creator) => {
      const givenName = cleanString(creator?.firstName);
      const familyName = cleanString(creator?.lastName);
      const name = cleanString(creator?.name) || [givenName, familyName].filter(Boolean).join(' ');
      return {
        name,
        givenName: givenName || undefined,
        familyName: familyName || undefined,
        affiliation: cleanString(creator?.affiliation) || undefined,
        orcid: cleanString(creator?.ORCID || creator?.orcid) || undefined,
      };
    })
    .filter((creator) => creator.name);
}

function yearFromDate(date) {
  return cleanString(date).match(/\d{4}/)?.[0] ?? '';
}

function safePdfFilename(input, fallbackKey) {
  const name = safeFileName(input || `${fallbackKey}.pdf`);
  return name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`;
}

async function loadPdfChild(apiKey, userId, itemKey, httpOptions = {}) {
  const children = await fetchJsonLimited(
    `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}/children?format=json&limit=100`,
    'Zotero child items',
    {
      headers: zoteroHeaders(apiKey),
      timeoutMs: resolveLimit(httpOptions?.timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
      maxBytes: resolveLimit(httpOptions?.maxBytes, DEFAULT_JSON_MAX_BYTES),
      signal: httpOptions?.signal,
    },
  );

  return (children ?? []).find((child) =>
    child?.data?.itemType === 'attachment' && child?.data?.contentType === 'application/pdf',
  ) ?? null;
}

async function lookupZoteroKey(apiKey, options = {}) {
  const trimmed = cleanString(apiKey);
  if (!trimmed) throw new Error('Zotero API key cannot be empty');

  const data = await fetchJsonLimited(`${ZOTERO_API_BASE}/keys/${encodeURIComponent(trimmed)}`, 'Zotero key', {
    headers: zoteroHeaders(trimmed),
    timeoutMs: resolveLimit(options?.timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
    maxBytes: resolveLimit(options?.maxBytes, DEFAULT_JSON_MAX_BYTES),
    signal: options?.signal,
  });

  return {
    userId: String(data.userID ?? data.user_id ?? ''),
    username: data.username ?? undefined,
  };
}

async function listZoteroLibraryItems(options) {
  const apiKey = cleanString(options.apiKey);
  const userId = cleanString(options.userId);
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const httpOptions = {
    timeoutMs: resolveLimit(options?.timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
    maxBytes: resolveLimit(options?.maxBytes, DEFAULT_JSON_MAX_BYTES),
    signal: options?.signal,
  };

  if (!apiKey) throw new Error('Zotero API key cannot be empty');
  if (!userId) throw new Error('Zotero user id cannot be empty');

  const items = await fetchJsonLimited(
    `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/top?format=json&sort=dateModified&direction=desc&limit=${limit}`,
    'Zotero items',
    {
      headers: zoteroHeaders(apiKey),
      ...httpOptions,
    },
  );
  const output = [];

  for (const item of items ?? []) {
    const itemType = item?.data?.itemType || 'unknown';
    const directAttachment = itemType === 'attachment' && item?.data?.contentType === 'application/pdf' ? item : null;
    const attachment = directAttachment ?? await loadPdfChild(apiKey, userId, item.key, httpOptions);

    output.push({
      itemKey: item.key,
      title: cleanString(item?.data?.title) || 'Untitled',
      creators: creatorSummary(item?.data?.creators),
      authors: creatorDetails(item?.data?.creators),
      year: yearFromDate(item?.data?.date),
      itemType,
      language: cleanString(item?.data?.language) || undefined,
      extra: cleanString(item?.data?.extra) || undefined,
      attachmentKey: attachment?.key,
      attachmentTitle: attachment?.data?.title,
      attachmentFilename: attachment?.data?.filename,
      localPdfPath: undefined,
    });
  }

  return output;
}

async function downloadZoteroAttachmentPdf(options, appPaths) {
  const apiKey = cleanString(options.apiKey);
  const userId = cleanString(options.userId);
  const attachmentKey = cleanString(options.attachmentKey);

  if (!apiKey) throw new Error('Zotero API key cannot be empty');
  if (!userId) throw new Error('Zotero user id cannot be empty');
  if (!attachmentKey) throw new Error('Zotero attachment key cannot be empty');

  const filename = safePdfFilename(options.filename, attachmentKey);
  const outputPath = path.join(appPaths.remotePdfDownloadDir, `${Buffer.from(attachmentKey).toString('base64url')}-${filename}`);
  await downloadUrlToFile(
    `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(attachmentKey)}/file`,
    outputPath,
    {
      headers: zoteroHeaders(apiKey),
      label: 'Zotero PDF download',
    },
  );
  return { path: outputPath, filename };
}

module.exports = {
  creatorSummary,
  lookupZoteroKey,
  listZoteroLibraryItems,
  downloadZoteroAttachmentPdf,
  yearFromDate,
};
