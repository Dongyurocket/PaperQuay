const fs = require('node:fs');
const path = require('node:path');
const { embedTexts: defaultEmbedTexts } = require('./utils.cjs');
const { buildEmbeddingModelKey } = require('../../src/shared/embeddingConfig.cjs');
const {
  createEvidenceRegistry, canonicalDocumentKey, cleanQuery, estimateTokens, trimToTokens,
} = require('./qaEvidenceRegistry.cjs');

const scopeDenied = () => ({ error: 'SCOPE_DENIED', message: '该文献不在本次问答允许的范围内，或已移出知识库。' });
const invalid = (message) => ({ error: 'INVALID_ARGUMENT', message });
const integer = (value, fallback, min, max) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const authorNames = (paper) => Array.isArray(paper.authors)
  ? paper.authors.map((author) => text(typeof author === 'string' ? author : author?.name)).filter(Boolean)
  : text(paper.authors || paper.creators).split(/[;,]/).map(text).filter(Boolean);
const aliases = (key) => {
  const canonical = canonicalDocumentKey(key);
  return canonical.includes(':') ? [canonical] : [canonical, `native-library:${canonical}`];
};

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

// Worker methods cannot receive a structured-cloned AbortSignal. Stop waiting
// immediately and discard late responses; HTTP embedding also receives signal.
function withSignal(operation, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal?.aborted) throw abortError();
      return operation();
    }).then((value) => {
      cleanup();
      if (signal?.aborted) reject(abortError());
      else resolve(value);
    }, (error) => { cleanup(); reject(error); });
  });
}

const stringProperty = { type: 'string' };
const paperRefProperty = { type: 'string', description: '文献短编号 P1 或真实 paperId。current 范围可省略。' };
const TOOL_SPECS = [
  ['search_evidence', '检索文献证据，返回可引用的 [Sn]、页码、检索通道与文本。', {
    query: stringProperty, mode: { type: 'string', enum: ['hybrid', 'keyword'], default: 'hybrid' },
    paperRefs: { type: 'array', items: stringProperty }, limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
  }, ['query']],
  ['get_paper_outline', '读取文献章节目录和页码。', {
    paperRef: paperRefProperty, maxDepth: { type: 'integer', minimum: 1, maximum: 4, default: 3 },
  }, []],
  ['read_paper_pages', '按顺序读取正文，每次最多 3 页。', {
    paperRef: paperRefProperty, pageStart: { type: 'integer', minimum: 1 }, pageEnd: { type: 'integer', minimum: 1 },
    sourceType: { type: 'string', enum: ['auto', 'mineru-markdown', 'pdf-text'], default: 'auto' },
  }, ['pageStart']],
  ['expand_chunk_context', '通过 S2 等证据编号读取相邻切片。', {
    citationId: stringProperty, before: { type: 'integer', minimum: 0, maximum: 4, default: 2 },
    after: { type: 'integer', minimum: 0, maximum: 4, default: 2 },
  }, ['citationId']],
  ['lookup_references', '查阅文献参考条目及其文库、当前问答范围状态。', {
    paperRef: paperRefProperty, query: stringProperty, limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
  ['list_scope_papers', '列出本次问答范围内允许检索的文献。', {
    query: stringProperty, author: stringProperty, yearFrom: { type: 'integer' }, yearTo: { type: 'integer' },
    categoryId: stringProperty, limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
];

function getToolDefinitions({ scopeMode = 'current' } = {}) {
  return TOOL_SPECS.filter(([name]) => scopeMode !== 'current' || name !== 'list_scope_papers')
    .map(([name, description, properties, required]) => ({
      type: 'function',
      function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
    }));
}

function boundedMetadata(response, field) {
  const rows = response[field];
  const kept = [];
  const truncated = { ...response, [field]: kept, truncated: true, message: '元数据已截断；请缩小查询范围。' };
  for (const row of rows) {
    kept.push(row);
    if (estimateTokens(JSON.stringify(truncated)) > 2500) { kept.pop(); break; }
  }
  return kept.length < rows.length ? truncated : response;
}

/**
 * Per-turn, read-only toolbox.
 * deps: { ragStore, scopeMode, currentDocumentKey, allowedPaperIds, papers,
 *   registry?, seedCitations?, embedding?, signal?, excludedRagKeys?,
 *   store?, knowledgeService?, appPaths?, outlineSnapshot?, referencesSnapshot?,
 *   embedTexts?, contextWindow?, usedContextTokens?, reservedOutputTokens?,
 *   maxEvidenceTokens? }.
 *
 * appPaths databases are opened read-only, closed after each metadata read.
 * Snapshots must already contain the renderer's effective repaired/edited text.
 */
function createQaRetrievalToolbox(deps = {}) {
  const scopeMode = deps.scopeMode ?? 'current';
  if (!['current', 'selected', 'library'].includes(scopeMode)) throw new Error('Invalid QA scopeMode');
  const currentDocumentKey = text(deps.currentDocumentKey);
  const selected = new Set(Array.from(deps.allowedPaperIds ?? [], canonicalDocumentKey));
  const registry = deps.registry ?? createEvidenceRegistry(deps);
  const initialPapers = deps.papers ?? deps.scopePapers ?? [];
  const knownPapers = new Map();
  for (const paper of initialPapers) {
    const entry = registry.registerPaper(paper);
    if (entry) knownPapers.set(canonicalDocumentKey(entry.documentKey), paper);
  }
  if (currentDocumentKey && !registry.resolvePaperRef(currentDocumentKey)) {
    registry.registerPaper({ documentKey: currentDocumentKey, paperId: canonicalDocumentKey(currentDocumentKey) });
  }
  for (const id of selected) {
    if (!registry.resolvePaperRef(id)) registry.registerPaper({ paperId: id, documentKey: id });
  }
  const embeddingCache = new Map();
  const embeddingModelKey = text(deps.embeddingModelKey) || (deps.embedding?.model ? buildEmbeddingModelKey(deps.embedding) : '');
  const appPaths = deps.appPaths ?? {};
  let knowledgeService = deps.knowledgeService;
  let ownsKnowledgeService = false;
  let closed = false;
  function service() {
    if (closed) return undefined;
    if (!knowledgeService && appPaths.dataDir) {
      const { PaperQuayKnowledgeService } = require('../mcp/knowledgeMcpService.cjs');
      knowledgeService = new PaperQuayKnowledgeService({ dataDir: appPaths.dataDir });
      ownsKnowledgeService = true;
    }
    return knowledgeService;
  }
  function close() {
    if (closed) return;
    closed = true;
    embeddingCache.clear();
    if (ownsKnowledgeService) {
      ownsKnowledgeService = false;
      return knowledgeService.close();
    }
  }
  function readDb(kind, callback, fallback) {
    const filename = appPaths[`${kind}DatabasePath`] || (appPaths.dataDir
      ? path.join(appPaths.dataDir, `paperquay-${kind}.sqlite`) : '');
    if (!filename || !fs.existsSync(filename)) return fallback;
    const { DatabaseSync } = require('./nodeSqlite.cjs');
    const db = new DatabaseSync(filename, { readOnly: true });
    try { return callback(db); } finally { db.close(); }
  }
  function hasTable(db, table) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  }
  function allowedKey(key) {
    const canonical = canonicalDocumentKey(key);
    return Boolean(canonical) && (scopeMode === 'library'
      || (scopeMode === 'current' && canonical === canonicalDocumentKey(currentDocumentKey))
      || (scopeMode === 'selected' && selected.has(canonical)));
  }
  async function exclusions(signal) {
    const values = deps.excludedRagKeys
      ? await withSignal(() => deps.excludedRagKeys(), signal)
      : deps.store?.listRagDisabledPaperIds
        ? await withSignal(() => deps.store.listRagDisabledPaperIds(), signal)
        : readDb('library', (db) => {
          if (!hasTable(db, 'papers')) return [];
          const columns = db.prepare('PRAGMA table_info(papers)').all();
          return columns.some((column) => column.name === 'rag_enabled')
            ? db.prepare('SELECT id FROM papers WHERE rag_enabled = 0').all().map((row) => row.id) : [];
        }, []);
    const result = new Set(Array.from(values ?? [], canonicalDocumentKey));
    for (const [key, paper] of knownPapers) {
      if (paper.ragEnabled === false || paper.ragEnabled === 0) result.add(key);
    }
    return result;
  }
  const visible = (key, excluded) => {
    const paper = registry.resolvePaperRef(key);
    return allowedKey(key) && !excluded.has(canonicalDocumentKey(key))
      && paper?.ragEnabled !== false && paper?.ragEnabled !== 0;
  };
  function resolve(ref) {
    const input = text(ref) || (scopeMode === 'current' ? currentDocumentKey : '');
    if (!input) return null;
    const known = registry.resolvePaperRef(input);
    if (known) return known;
    // Unknown short handles are never interpreted as real paper IDs.
    if (/^P\d+$/.test(input)) return null;
    return { paperId: canonicalDocumentKey(input), documentKey: input };
  }
  function snapshot(value, paper, field) {
    const current = canonicalDocumentKey(paper.documentKey) === canonicalDocumentKey(currentDocumentKey);
    if (Array.isArray(value)) return current ? value : [];
    if (Array.isArray(value?.[field])) return current ? value[field] : [];
    const entry = value?.[paper.documentKey] ?? value?.[paper.paperId] ?? value?.[paper.paperRef];
    return Array.isArray(entry) ? entry : Array.isArray(entry?.[field]) ? entry[field] : [];
  }
  function paperExists(paper) {
    if (/^(standalone|zotero-local):/.test(paper.documentKey) || ['standalone', 'zotero-local'].includes(paper.source)) return false;
    return readDb('library', (db) => hasTable(db, 'papers')
      && Boolean(db.prepare('SELECT id FROM papers WHERE id = ?').get(paper.paperId)), Boolean(knownPapers.get(canonicalDocumentKey(paper.documentKey))));
  }
  function ragKeys(paper) {
    // Preserve the real key for inverse lookup. Try both native-library aliases
    // for reads, since older indexes used bare IDs.
    return [...new Set([paper.documentKey, ...aliases(paper.documentKey)])];
  }
  async function guarded(operation, signal) {
    const excluded = await exclusions(signal);
    let response;
    // aiCommands-style bounded recheck: exclusions accumulate across retries.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await withSignal(() => operation(excluded), signal);
      const current = await exclusions(signal);
      const changed = [...current].some((key) => !excluded.has(key));
      for (const key of current) excluded.add(key);
      if (!changed) break;
    }
    // Third checkpoint even on the stable path; never publish from a stale
    // permission snapshot. A final change is filtered without another fetch.
    for (const key of await exclusions(signal)) excluded.add(key);
    if (signal?.aborted) throw abortError();
    return { response, excluded };
  }
  function excludedKeys(excluded) { return [...excluded].flatMap(aliases); }

  function evidenceResponse(rows, cap, excluded, extra = {}) {
    const evidence = [];
    let remaining = cap;
    let truncated = Boolean(extra.truncated);
    for (const row of rows) {
      if (!visible(row.documentKey, excluded) || !['mineru-markdown', 'pdf-text'].includes(row.sourceType)) continue;
      const previous = registry.listCitations().find((citation) =>
        canonicalDocumentKey(citation.documentKey) === canonicalDocumentKey(row.documentKey)
        && citation.sourceType === row.sourceType && citation.chunkId === row.chunkId);
      const base = {
        documentKey: row.documentKey, sourceType: row.sourceType, chunkId: row.chunkId,
        pageNumber: Number.isInteger(row.pageIndex) ? row.pageIndex + 1 : null,
        sectionPath: row.sectionPath ?? null, channels: row.channels ?? [],
      };
      if (previous) {
        const entry = { ...base, citationId: `S${previous.label.replace(/^[sS]/, '')}`, alreadySeen: true, snippetPreview: previous.previewText };
        const cost = estimateTokens(JSON.stringify(entry));
        if (cost > remaining) { truncated = true; break; }
        remaining -= cost;
        evidence.push(entry);
        continue;
      }
      // Include JSON metadata/escaping in the per-call budget as well as text.
      const overhead = estimateTokens(JSON.stringify({ ...base, citationId: 'S999999', alreadySeen: false, text: '' })) + 16;
      const budget = Math.min(registry.getBudget().remainingEvidenceTokens, remaining - overhead);
      if (budget <= 0) { truncated = true; break; }
      let content = trimToTokens(row.text ?? '', budget);
      while (content && estimateTokens(JSON.stringify({ text: content })) > budget + 4) {
        content = trimToTokens(content, Math.max(0, estimateTokens(content) - 16));
      }
      if (!content) continue;
      truncated ||= content.length < (row.text ?? '').length;
      const registered = registry.registerEvidence({ ...row, text: content });
      if (registered.error) { truncated = true; break; }
      const entry = { ...base, citationId: registered.citationId, alreadySeen: false, text: content };
      remaining -= estimateTokens(JSON.stringify(entry));
      evidence.push(entry);
    }
    return {
      ...extra, evidence, truncated,
      ...(truncated ? { message: '结果已截断；请缩小范围、继续读页或基于已有证据作答。' } : {}),
    };
  }

  async function search(args, signal) {
    const query = cleanQuery(args.query);
    if (!query || query.length > 2000) return invalid('query 必须为 1..2000 字符。');
    if (args.mode !== undefined && !['hybrid', 'keyword'].includes(args.mode)) return invalid('mode 必须为 hybrid 或 keyword。');
    if (args.paperRefs !== undefined && (!Array.isArray(args.paperRefs) || !args.paperRefs.length)) return invalid('paperRefs 必须为非空数组。');
    const targets = args.paperRefs?.map(resolve);
    if (targets?.some((paper) => !paper || !allowedKey(paper.documentKey))) return scopeDenied();
    const limit = integer(args.limit, 5, 1, 10);
    const mode = args.mode === 'keyword' || !text(deps.embedding?.model) ? 'keyword' : 'hybrid';
    const { response, excluded } = await guarded(async (blocked) => {
      if (targets?.some((paper) => !visible(paper.documentKey, blocked))) return scopeDenied();
      const keys = targets ? targets.flatMap(ragKeys)
        : scopeMode === 'current' ? aliases(currentDocumentKey)
          : scopeMode === 'selected' ? [...selected].flatMap(aliases) : null;
      if (keys && !keys.some((key) => visible(key, blocked))) return [];
      let queryEmbedding;
      if (mode === 'hybrid') {
        if (!embeddingCache.has(query)) {
          const promise = withSignal(() => (deps.embedTexts ?? defaultEmbedTexts)([query], { ...deps.embedding, signal }), signal)
            .then((vectors) => vectors[0]);
          embeddingCache.set(query, promise);
          promise.catch(() => { if (embeddingCache.get(query) === promise) embeddingCache.delete(query); });
        }
        queryEmbedding = await withSignal(() => embeddingCache.get(query), signal);
      }
      if (signal?.aborted) throw abortError();
      const request = {
        queryText: query, topK: limit, ...(keys ? { documentKeys: keys } : {}),
        excludedDocumentKeys: excludedKeys(blocked),
        ...(embeddingModelKey ? { embeddingModelKey } : {}),
        ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
        ...(deps.sourceSignature ? { sourceSignature: deps.sourceSignature } : {}),
      };
      return mode === 'keyword'
        ? deps.ragStore.retrieveKeywordChunks(request)
        : deps.ragStore.retrieveDocumentChunks({ ...request, queryEmbedding });
    }, signal);
    if (response?.error) return response;
    const rows = Array.isArray(response) ? response : response?.results ?? [];
    const targetKeys = targets && new Set(targets.map((paper) => canonicalDocumentKey(paper.documentKey)));
    return evidenceResponse(rows.filter((row) => !targetKeys || targetKeys.has(canonicalDocumentKey(row.documentKey))).slice(0, limit),
      2400, excluded, { retrievalMode: mode });
  }

  async function readPages(args, paper, blocked, signal) {
    const pageStart = args.pageStart;
    const requestedEnd = args.pageEnd ?? pageStart;
    if (!Number.isInteger(pageStart) || pageStart < 1 || !Number.isInteger(requestedEnd) || requestedEnd < pageStart) {
      return invalid('pageStart/pageEnd 必须为正整数，且 pageEnd >= pageStart。');
    }
    const sourceType = args.sourceType ?? 'auto';
    if (!['auto', 'mineru-markdown', 'pdf-text'].includes(sourceType)) return invalid('无效的 sourceType。');
    const pageEnd = Math.min(requestedEnd, pageStart + 2);
    const slices = [];
    for (const documentKey of ragKeys(paper)) {
      const result = await withSignal(() => deps.ragStore.readDocumentPages({
        documentKey, pageStart, pageEnd, sourceType, excludedDocumentKeys: excludedKeys(blocked),
      }), signal);
      slices.push(...(result?.slices ?? []));
    }
    // The two native-library aliases may have independent old/new indexes.
    // Select one identity/source per page before allocating citation handles.
    const mineruPages = new Set(slices.filter((slice) => slice.sourceType === 'mineru-markdown').map((slice) => slice.pageIndex));
    const seen = new Set();
    const preferred = slices.filter((slice) => {
      if (sourceType !== 'auto' && slice.sourceType !== sourceType) return false;
      if (sourceType === 'auto' && slice.sourceType === 'pdf-text' && mineruPages.has(slice.pageIndex)) return false;
      const key = `${slice.sourceType}::${slice.chunkId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.pageIndex - b.pageIndex || (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
    return { slices: preferred, pageStart, pageEnd, truncated: requestedEnd > pageEnd };
  }

  async function outline(args, paper, signal) {
    const maxDepth = integer(args.maxDepth, 3, 1, 4);
    let sections = [];
    if (paperExists(paper) && service()?.getPaperOutline) {
      const result = await withSignal(() => service().getPaperOutline({ paperId: paper.paperId, maxDepth }), signal);
      sections = result?.sections ?? [];
    }
    if (!sections.length) sections = snapshot(deps.outlineSnapshot, paper, 'sections');
    if (!sections.length) {
      sections = readDb('rag', (db) => {
        if (!hasTable(db, 'rag_chunks')) return [];
        const rows = db.prepare(`
          SELECT c.section_path AS sectionPath, MIN(c.page_index) AS pageIndex, MIN(c.chunk_index) AS firstChunk
          FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
          WHERE c.document_key IN (SELECT value FROM json_each(?)) AND i.status = 'ready'
            AND c.source_type IN ('mineru-markdown', 'pdf-text') AND c.section_path IS NOT NULL
          GROUP BY c.section_path ORDER BY firstChunk LIMIT 300
        `).all(JSON.stringify(ragKeys(paper)));
        return rows.map((row) => {
          let parts;
          try { parts = JSON.parse(row.sectionPath); } catch { parts = row.sectionPath.split('>').map(text).filter(Boolean); }
          if (!Array.isArray(parts)) parts = [row.sectionPath];
          return { title: parts.at(-1), level: parts.length, pageNumber: row.pageIndex == null ? null : row.pageIndex + 1 };
        });
      }, []);
    }
    const filtered = sections.filter((section) => (section.level ?? 1) <= maxDepth);
    return {
      sections: filtered.slice(0, 80).map((section) => ({
        title: section.title, level: section.level ?? 1,
        pageNumber: section.pageNumber ?? (Number.isInteger(section.pageIndex) ? section.pageIndex + 1 : null),
      })),
      truncated: filtered.length > 80,
    };
  }

  async function references(args, paper, signal) {
    const limit = integer(args.limit, 8, 1, 15);
    const query = text(args.query).toLowerCase().replace(/^\[(\d+)\]$/, '$1');
    const matches = (ref) => !query || String(ref.seq) === query
      || [ref.title, ref.authors, ref.unstructured, ref.doi].some((value) => String(value ?? '').toLowerCase().includes(query));
    let rows = snapshot(deps.referencesSnapshot, paper, 'references');
    const inLibrary = paperExists(paper);
    if (inLibrary && service()?.listPaperReferences) {
      rows = [];
      let offset = 0;
      do {
        const page = await withSignal(() => service().listPaperReferences({ paperId: paper.paperId, limit: 200, offset, resolveInLibrary: true }), signal);
        rows.push(...(page?.references ?? []).filter(matches));
        if (!page?.nextOffset || page.nextOffset <= offset) break;
        offset = page.nextOffset;
      } while (rows.length < limit);
    } else if (inLibrary) {
      rows = readDb('library', (db) => {
        if (!hasTable(db, 'paper_references')) return [];
        const refs = db.prepare('SELECT * FROM paper_references WHERE paper_id = ? ORDER BY seq').all(paper.paperId);
        return refs.filter(matches).slice(0, limit).map((ref) => {
          const match = db.prepare(`SELECT id FROM papers
            WHERE (? != '' AND lower(doi) = ?) OR (? != '' AND lower(title) = ?) LIMIT 1`)
            .get(text(ref.doi).toLowerCase(), text(ref.doi).toLowerCase(), text(ref.title).toLowerCase(), text(ref.title).toLowerCase());
          const { paper_id: _owner, ...fields } = ref;
          return { ...fields, inLibrary: Boolean(match), paperId: match?.id ?? null };
        });
      }, rows);
    }
    return !inLibrary && !rows.length
      ? { available: false, reason: 'non-library-document', references: [] }
      : { available: true, references: rows.filter(matches).slice(0, limit) };
  }

  async function listPapers(args, blocked, signal) {
    const limit = integer(args.limit, 8, 1, 15);
    let papers = initialPapers;
    const searched = scopeMode === 'library' && typeof service()?.searchPapers === 'function';
    if (searched) {
      papers = [];
      let offset = 0;
      do {
        const page = await withSignal(() => service().searchPapers({ ...args, ragEnabled: true, limit: 50, offset }), signal);
        papers.push(...(page?.papers ?? []).filter((paper) =>
          visible(paper.documentKey || paper.paperId || paper.id, blocked) && paper.ragEnabled !== false && paper.ragEnabled !== 0));
        if (!page?.papers?.length || page.hasMore === false
          || (page.hasMore !== true && offset + page.papers.length >= (page.matchedTotal ?? page.total ?? 0))) break;
        offset += page.papers.length;
      } while (papers.length < limit);
    } else if (scopeMode === 'selected') {
      papers = [...initialPapers];
      for (const id of selected) {
        if (blocked.has(id) || papers.some((paper) => canonicalDocumentKey(paper.documentKey || paper.paperId || paper.id) === id)) continue;
        const details = deps.store?.getPaper ? await withSignal(() => deps.store.getPaper(id), signal)
          : service()?.getPaperDetails ? await withSignal(() => service().getPaperDetails({ paperId: id }), signal) : null;
        if (details) papers.push(details);
      }
    }
    if (!searched && !deps.store?.getPaper && !service()?.getPaperDetails) {
      const stored = readDb('library', (db) => {
        if (!hasTable(db, 'papers')) return [];
        const columns = db.prepare('PRAGMA table_info(papers)').all();
        const ragEnabled = columns.some((column) => column.name === 'rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled';
        const rows = db.prepare(`SELECT id AS paperId, title, year, ${ragEnabled} FROM papers
          ${scopeMode === 'selected' ? 'WHERE id IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`)
          .all(...(scopeMode === 'selected' ? [JSON.stringify([...selected])] : []));
        return rows.map((paper) => ({
          ...paper,
          authors: hasTable(db, 'authors') ? db.prepare('SELECT name FROM authors WHERE paper_id = ? ORDER BY sort_order').all(paper.paperId).map((row) => row.name) : [],
          categoryIds: hasTable(db, 'paper_categories') ? db.prepare('SELECT category_id FROM paper_categories WHERE paper_id = ?').all(paper.paperId).map((row) => row.category_id) : [],
        }));
      }, []);
      const known = new Set(papers.map((paper) => canonicalDocumentKey(paper.documentKey || paper.paperId || paper.id)));
      papers = [...papers, ...stored.filter((paper) => !known.has(canonicalDocumentKey(paper.paperId)))];
    }
    return papers.filter((paper) => {
      const id = paper.documentKey || paper.paperId || paper.id;
      const author = authorNames(paper).join(', ');
      if (!visible(id, blocked) || paper.ragEnabled === false || paper.ragEnabled === 0) return false;
      if (searched) return true; // searchPapers also searches keywords/translated titles.
      return (!args.query || `${paper.title ?? ''} ${author}`.toLowerCase().includes(text(args.query).toLowerCase()))
        && (!args.author || author.toLowerCase().includes(text(args.author).toLowerCase()))
        && (args.yearFrom == null || Number(paper.year) >= args.yearFrom)
        && (args.yearTo == null || Number(paper.year) <= args.yearTo)
        && (!args.categoryId
          || (paper.categoryIds ?? paper.categories?.map((category) => typeof category === 'string' ? category : category.id) ?? []).includes(args.categoryId));
    }).slice(0, limit);
  }

  async function execute(name, args = {}, options = {}) {
    const signal = options.signal && deps.signal
      ? AbortSignal.any([options.signal, deps.signal]) : options.signal ?? deps.signal;
    if (signal?.aborted) throw abortError();
    if (closed) return { error: 'TOOLBOX_CLOSED', message: '只读检索工具箱已关闭。' };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid('工具参数必须为对象。');
    if (!TOOL_SPECS.some(([toolName]) => toolName === name)) return { error: 'UNKNOWN_TOOL', message: '未知的只读检索工具。' };
    if (name === 'list_scope_papers' && scopeMode === 'current') return scopeDenied();
    for (const field of ['query', 'paperRef', 'citationId', 'author', 'categoryId']) {
      if (args[field] !== undefined && typeof args[field] !== 'string') return invalid(`${field} 必须为字符串。`);
    }
    if (args.paperRefs !== undefined && (!Array.isArray(args.paperRefs)
      || args.paperRefs.some((ref) => typeof ref !== 'string' || !ref.trim()))) return invalid('paperRefs 必须为文献编号数组。');
    try {
      if (name === 'search_evidence') return await search(args, signal);
      if (name === 'list_scope_papers') {
        const { response, excluded } = await guarded((blocked) => listPapers(args, blocked, signal), signal);
        const papers = response.filter((paper) => visible(paper.documentKey || paper.paperId || paper.id, excluded)
          && paper.ragEnabled !== false && paper.ragEnabled !== 0);
        const statuses = deps.ragStore?.listIndexStatuses
          ? await withSignal(() => deps.ragStore.listIndexStatuses(), signal) : [];
        // Status reads can yield too: recheck before publishing paper metadata.
        const finalExcluded = await exclusions(signal);
        for (const key of finalExcluded) excluded.add(key);
        return boundedMetadata({ papers: papers.filter((paper) => visible(paper.documentKey || paper.paperId || paper.id, excluded)).map((paper) => {
          const mapped = registry.registerPaper(paper);
          const author = authorNames(paper)[0];
          return {
            paperRef: mapped.paperRef, paperId: mapped.paperId, title: paper.title ?? '',
            year: paper.year ?? null, firstAuthor: paper.firstAuthor || author || '',
            ragReady: paper.ragReady ?? (Array.isArray(statuses) && statuses.some((status) =>
              canonicalDocumentKey(status.documentKey) === canonicalDocumentKey(mapped.documentKey)
              && status.status === 'ready' && status.sourceType !== 'note')),
          };
        }) }, 'papers');
      }
      const anchor = name === 'expand_chunk_context' ? registry.getByCitationId(args.citationId) : null;
      if (name === 'expand_chunk_context' && !anchor) return invalid('citationId 未定位到已登记证据。');
      const paper = anchor ? resolve(anchor.documentKey) : resolve(args.paperRef);
      if (!paper || !allowedKey(paper.documentKey)) return scopeDenied();
      const { response, excluded } = await guarded(async (blocked) => {
        if (!visible(paper.documentKey, blocked)) return scopeDenied();
        if (name === 'get_paper_outline') return outline(args, paper, signal);
        if (name === 'lookup_references') return references(args, paper, signal);
        if (name === 'read_paper_pages') return readPages(args, paper, blocked, signal);
        return deps.ragStore.getChunkContext({
          documentKey: anchor.documentKey, sourceType: anchor.sourceType, chunkId: anchor.chunkId,
          before: integer(args.before, 2, 0, 4), after: integer(args.after, 2, 0, 4),
          excludedDocumentKeys: excludedKeys(blocked),
        });
      }, signal);
      if (!visible(paper.documentKey, excluded)) return scopeDenied();
      if (response?.error) return response;
      if (name === 'get_paper_outline') return boundedMetadata(response, 'sections');
      if (name === 'lookup_references') {
        return boundedMetadata({ ...response, references: response.references.map((ref) => {
          const matched = ref.paperId && resolve(ref.paperId);
          const inScope = matched && visible(matched.documentKey, excluded);
          const mapped = inScope && registry.registerPaper(matched);
          return { ...ref, inLibrary: Boolean(ref.inLibrary || ref.paperId), inScopePaperRef: mapped?.paperRef ?? null };
        }) }, 'references');
      }
      const rows = (response?.slices ?? []).map((slice) => ({
        ...slice, documentKey: slice.documentKey ?? anchor?.documentKey ?? paper.documentKey,
        sourceType: slice.sourceType ?? anchor?.sourceType,
        sectionPath: slice.sectionPath ?? response.sectionPath,
      })).filter((slice) => canonicalDocumentKey(slice.documentKey) === canonicalDocumentKey(paper.documentKey)
        && (name !== 'read_paper_pages' || (Number.isInteger(slice.pageIndex)
          && slice.pageIndex >= response.pageStart - 1 && slice.pageIndex <= response.pageEnd - 1)));
      return evidenceResponse(rows, name === 'read_paper_pages' ? 2700 : 1700, excluded, {
        truncated: response?.truncated ?? false,
        ...(name === 'read_paper_pages' ? { pageStart: response.pageStart, pageEnd: response.pageEnd } : {}),
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      return { error: 'TOOL_FAILED', message: '只读检索失败，请换用其他检索方式。' };
    }
  }

  return {
    registry, execute, executeTool: execute,
    close, dispose: close,
    getToolDefinitions: () => getToolDefinitions({ scopeMode }),
  };
}

module.exports = { createQaRetrievalToolbox, getToolDefinitions };
