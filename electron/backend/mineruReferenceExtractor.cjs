'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { normalizeMineruJsonPages, flattenNormalizedMineruPages } = require('../../src/shared/mineruBlockAdapter.cjs');
const { probePaperMineruStatus, resolveEffectiveMineruCacheRoot } = require('./mineruCacheCommands.cjs');
const { resolveMineruAssetPath } = require('./mineruAssetPaths.cjs');
const { extractArxivId } = require('./libraryMetadata.cjs');
const { normalizeDoi, normalizeTitleForDuplicate } = require('../shared/libraryDomain.cjs');
const { withTransaction } = require('./nodeSqlite.cjs');

function blockText(value) {
  if (Array.isArray(value)) return value.map(blockText).join('');
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value.list_items)) return value.list_items.map(blockText).join('\n');
  return blockText(value.text ?? value.title_content ?? value.paragraph_content ??
    value.item_content ?? value.content ?? value.value);
}

async function readMineru(context, paperId) {
  const { store, pathPolicy, appSettings } = context;
  const paper = store.getPaper(paperId);
  if (!paper) throw new Error(`Unknown paper: ${paperId}`);
  const cacheRoot = resolveEffectiveMineruCacheRoot(context);
  const cached = store.getPaperProcessingStatus?.(paperId)?.mineruCacheDir;
  const mineruCacheDir = cached && (!pathPolicy || pathPolicy.isReadAllowed(cached)) ? cached : null;
  let autoLoadSiblingJson = true;
  try {
    const publicSettings = appSettings?.getPublic?.()?.settings;
    if (publicSettings && typeof publicSettings.autoLoadSiblingJson === 'boolean') {
      autoLoadSiblingJson = publicSettings.autoLoadSiblingJson;
    }
  } catch {
    autoLoadSiblingJson = true;
  }
  let storageDir = '';
  try {
    const libSettings = typeof store.loadSettings === 'function'
      ? store.loadSettings()
      : store.load?.()?.settings;
    if (typeof libSettings?.storageDir === 'string') {
      storageDir = libSettings.storageDir.trim();
    }
  } catch {
    storageDir = '';
  }
  const status = await probePaperMineruStatus(
    { ...paper, mineruCacheDir },
    { cacheRoot, autoLoadSiblingJson, storageDir },
  );
  const directory = status.mineruCacheDir;
  async function read(name) {
    if (!directory) return '';
    const file = resolveMineruAssetPath(directory, name).path;
    if (!file || (pathPolicy && !pathPolicy.isReadAllowed(file))) return '';
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return '';
      throw error;
    }
  }
  let blocks = [];
  for (const file of ['content_list_v2.json', 'content_list.json']) {
    const json = await read(file);
    if (!json) continue;
    try {
      const pages = normalizeMineruJsonPages(JSON.parse(json));
      blocks = flattenNormalizedMineruPages(pages).map(({ block, blockId, pageIndex }) => ({
        text: blockText(block.content).trim(), blockId, pageIndex, type: block.type,
      })).filter(block => block.text);
      if (blocks.length) break;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return { blocks, markdown: await read('full.md') };
}

const marker = /^(?:[-*]\s+)?(?:\[\d+\]|【\d+】|\d+[.)、])\s*/;
function parseReference(rawText) {
  const raw = rawText.replace(marker, '').replace(/\s+/g, ' ').trim();
  let doi = raw.match(/10\.\d{4,9}\/[^\s<>"，。]+/i)?.[0].replace(/[.,;]+$/, '');
  if (doi?.endsWith(')') && !doi.includes('(')) doi = doi.slice(0, -1);
  const arxivId = extractArxivId(raw);
  const year = raw.match(/(?<!\d)(?:18|19|20)\d{2}(?!\d)/)?.[0];
  const body = raw.replace(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:|arxiv\s*:|https?:\/\/arxiv\.org\/).*$/i, '');
  const quoted = body.match(/["“]([^"”]+)["”]/);
  const dated = body.match(/^(.+?)\s*\((?:19|20)\d{2}[a-z]?\)\.?\s+(.+)$/i);
  const parts = body.split(/[。．]|\.\s+|(?=\[[JMCDA]\])/i).map(part => part.trim()).filter(Boolean);
  const hasAuthor = parts.length > 1 && !/^\[|^\d{4}/.test(parts[1]);
  let names = '';
  let title = parts[0];
  if (quoted) {
    names = body.slice(0, quoted.index);
    title = quoted[1];
  } else if (dated) {
    names = dated[1];
    title = dated[2].split(/\.\s+|[。．]/)[0];
  } else if (hasAuthor) {
    names = parts[0];
    title = parts[1];
  }
  title = (title || doi || arxivId || raw).replace(/[.,，。]+$/, '');
  const authors = names.replace(/[,， ]+$/, '').split(/\s*(?:;|，|、| and | & |,(?=\s*[\u4e00-\u9fff])|(?<=\.),\s*(?:&\s*)?)\s*/i)
    .map(name => name.trim()).filter(Boolean);
  return { rawText, title, authors, year: year ? Number(year) : null, doi: doi?.toLowerCase() ?? null, arxivId };
}

function parseReferencesFromText(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim().replace(/\*\*/g, ''));
  const start = lines.findIndex(line => /^(?:#+\s*)?(?:\d+[.、]?\s*)?(?:references|bibliography|参\s*考\s*文\s*献)\s*[:：]?$/i.test(line));
  if (start < 0) return [];
  const entries = [];
  let numbered = false;
  for (const line of lines.slice(start + 1)) {
    if (/^(?:#+\s|appendix\b|acknowledg(?:e)?ments\b|附录|致谢)/i.test(line)) break;
    if (!line) continue;
    if (marker.test(line)) numbered = true;
    else if (numbered && entries.length) {
      entries[entries.length - 1] += ' ' + line;
      continue;
    }
    entries.push(line);
  }
  return entries.map(parseReference).filter(ref => ref.title || ref.doi || ref.arxivId);
}

function referenceKey(ref) {
  if (ref.doi) return 'doi:' + normalizeDoi(ref.doi);
  if (ref.arxivId) return 'arxiv:' + ref.arxivId;
  return normalizeTitleForDuplicate(ref.title || ref.unstructured);
}

function createMineruReferenceExtractor(context) {
  const { store, graphSnapshotCache } = context;
  return {
    async extract({ paperId, force = false }) {
      const { blocks, markdown } = await readMineru(context, paperId);
      const structured = blocks.map(block => (block.type === 'title' ? '# ' : '') + block.text).join('\n');
      const parsed = [...parseReferencesFromText(markdown), ...parseReferencesFromText(structured)];
      const unique = new Map(parsed.map(ref => [referenceKey(ref), ref]));
      const db = store.getDatabase();
      const savedCount = withTransaction(db, () => {
        if (force && unique.size) db.prepare("DELETE FROM paper_references WHERE paper_id=? AND id LIKE 'mineru:%'").run(paperId);
        const previous = store.loadReferences(paperId);
        const known = new Set(previous.map(referenceKey));
        let seq = previous.reduce((max, row) => Math.max(max, row.seq), 0);
        let saved = 0;
        const insert = db.prepare(`INSERT INTO paper_references
          (id,paper_id,seq,doi,arxiv_id,title,authors,year,unstructured,fetched_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`);
        for (const [key, ref] of unique) {
          if (!key || known.has(key)) continue;
          insert.run('mineru:' + randomUUID(), paperId, ++seq, ref.doi, ref.arxivId,
            ref.title, ref.authors.join('; '), ref.year, ref.rawText, Date.now());
          saved++;
        }
        return saved;
      });
      if (savedCount || force) graphSnapshotCache?.invalidate();
      return { paperId, extractedCount: unique.size, savedCount };
    },
  };
}

module.exports = { createMineruReferenceExtractor, readMineru, parseReference, parseReferencesFromText };
