const fs = require('node:fs');
const path = require('node:path');
const { embedTexts: defaultEmbedTexts } = require('./utils.cjs');
const { buildEmbeddingModelKey } = require('../../src/shared/embeddingConfig.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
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
const aliases = (key) => paperIdCandidates(key);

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
const booleanProperty = { type: 'boolean' };
const paperRefProperty = { type: 'string', description: '文献短编号 P1 或真实 paperId。current 范围可省略。' };
const MAX_FIGURE_IMAGES_PER_TURN = 2;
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
  ['read_paper_figure', '读取论文图表或表格的图注、解析表格正文与元信息；视觉模型按需附带图片（单问最多 2 张）。', {
    paperRef: paperRefProperty,
    blockId: { type: 'string', description: 'MinerU 块编号，如 page-3-block-2。' },
    pageNumber: { type: 'integer', minimum: 1, description: '1-based 页码，未提供 blockId 时按页定位首个图表/表格。' },
    includeImage: { type: 'boolean', default: false, description: '仅当需要看图且当前模型支持视觉时设为 true。' },
  }, []],
  ['search_notes_and_annotations', '检索当前允许范围内的用户笔记与 PDF 批注/高亮，返回独立标识 [N1]/[ANN1]（用户笔记不等同于论文原文结论）。', {
    query: stringProperty,
    paperRef: paperRefProperty,
    kind: { type: 'string', enum: ['all', 'notes', 'annotations'], default: 'all' },
    limit: { type: 'integer', minimum: 1, maximum: 15, default: 8 },
  }, []],
  ['get_paper_graph_neighbors', '在全库（library）范围内查询某篇文献的本地知识图谱邻域（引用、语义相似、自定义关系、合著者与关联笔记），纯只读无落盘。', {
    paperRef: paperRefProperty,
    includeCitations: { ...booleanProperty, default: true },
    includeSemantic: { ...booleanProperty, default: true },
    includeCustomRelations: { ...booleanProperty, default: true },
    includeCoAuthors: { ...booleanProperty, default: true },
    includeNotes: { ...booleanProperty, default: false },
    limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
  }, ['paperRef']],
];

function getToolDefinitions({
  scopeMode = 'current',
  includeNotes = true,
  includeFigure = true,
  includeGraph = true,
} = {}) {
  return TOOL_SPECS.filter(([name]) => {
    if (scopeMode === 'current' && name === 'list_scope_papers') return false;
    if (name === 'get_paper_graph_neighbors' && (scopeMode !== 'library' || includeGraph === false)) return false;
    if (name === 'search_notes_and_annotations' && includeNotes === false) return false;
    if (name === 'read_paper_figure' && includeFigure === false) return false;
    return true;
  }).map(([name, description, properties, required]) => ({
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
/**
 * @param {any} [deps]
 */
function createQaRetrievalToolbox(deps = {}) {
  const scopeMode = deps.scopeMode ?? 'current';
  if (!['current', 'selected', 'library'].includes(scopeMode)) throw new Error('Invalid QA scopeMode');
  const currentDocumentKey = text(deps.currentDocumentKey);
  const selected = new Set(Array.from(deps.allowedPaperIds ?? [], canonicalPaperId).filter(Boolean));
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
  const includeNotesTool = deps.includeNotes !== false;
  const includeFigureTool = deps.includeFigure !== false;
  const includeGraphTool = deps.includeGraph !== false;
  const supportsVision = deps.supportsVision === true;
  let attachedFigureImages = 0;
  const pendingImages = [];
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
    pendingImages.length = 0;
    if (ownsKnowledgeService) {
      ownsKnowledgeService = false;
      return knowledgeService.close();
    }
  }
  function drainPendingImages() {
    if (!pendingImages.length) return [];
    return pendingImages.splice(0, pendingImages.length);
  }
  function readDb(kind, callback, fallback) {
    const filename = appPaths[`${kind}DatabasePath`] || (appPaths.dataDir
      ? path.join(appPaths.dataDir, `paperquay-${kind}.sqlite`) : '');
    if (!filename || !fs.existsSync(filename)) return fallback;
    const { DatabaseSync } = require('./nodeSqlite.cjs');
    const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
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
  function assertPaperAllowed(ref) {
    const paper = resolve(ref);
    if (!paper || !allowedKey(paper.documentKey)) return null;
    return paper;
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
      const rawText = row.text ?? '';
      let content = trimToTokens(rawText, budget);
      while (content && estimateTokens(JSON.stringify({ text: content })) > budget + 4) {
        content = trimToTokens(content, Math.max(0, estimateTokens(content) - 16));
      }
      if (!content) {
        if (rawText.length > 0) truncated = true;
        continue;
      }
      truncated ||= content.length < rawText.length;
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

  function snapshotObject(value, paper) {
    if (!value || typeof value !== 'object') return null;
    const direct = value[paper.documentKey] ?? value[paper.paperId] ?? value[paper.paperRef];
    if (direct && typeof direct === 'object') return direct;
    const isCurrent = canonicalDocumentKey(paper.documentKey) === canonicalDocumentKey(currentDocumentKey);
    return isCurrent && !Array.isArray(value) && (value.paper || value.citations || value.semanticNeighbors || value.customRelations || value.coAuthors || value.found !== undefined)
      ? value
      : null;
  }

  async function readFigure(args, paper, signal) {
    const blockId = text(args.blockId);
    const hasPageNumber = args.pageNumber !== undefined && args.pageNumber !== null;
    const pageNumber = hasPageNumber ? args.pageNumber : null;
    if (hasPageNumber && (!Number.isInteger(pageNumber) || pageNumber < 1)) {
      return invalid('pageNumber 必须为正整数。');
    }
    if (!blockId && pageNumber === null) {
      return invalid('read_paper_figure 必须提供 blockId 或 pageNumber。');
    }
    if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
      return invalid('includeImage 必须为布尔值。');
    }

    let raw = null;
    const snapItems = snapshot(deps.figureSnapshot, paper, 'figures');
    if (snapItems.length > 0) {
      raw = blockId
        ? snapItems.find((item) => text(item?.blockId) === blockId) ?? null
        : snapItems.find((item) =>
          (Number.isInteger(item?.pageNumber) && item.pageNumber === pageNumber)
          || (Number.isInteger(item?.pageIndex) && item.pageIndex === pageNumber - 1),
        ) ?? null;
      if (raw) raw = { found: true, ...raw };
    } else {
      const snapObj = snapshotObject(deps.figureSnapshot, paper);
      if (snapObj) {
        const matchesBlock = !blockId || text(snapObj.blockId) === blockId;
        const matchesPage = pageNumber === null
          || snapObj.pageNumber === pageNumber
          || (Number.isInteger(snapObj.pageIndex) && snapObj.pageIndex === pageNumber - 1);
        if (matchesBlock && matchesPage) raw = { found: true, ...snapObj };
      }
    }

    if (!raw && typeof deps.readPaperFigure === 'function') {
      raw = await withSignal(() => deps.readPaperFigure({
        paperId: paper.paperId,
        documentKey: paper.documentKey,
        blockId,
        pageNumber,
      }), signal);
    } else if (!raw && paperExists(paper) && typeof service()?.readPaperFigure === 'function') {
      raw = await withSignal(() => service().readPaperFigure({
        paperId: paper.paperId,
        blockId,
        pageNumber,
      }), signal);
    }

    if (!raw || raw.found === false) {
      return {
        available: Boolean(raw),
        found: false,
        paperId: paper.paperId,
        blockId: blockId || null,
        pageNumber,
        reason: raw?.reason || '未找到对应的图表或表格解析缓存。',
        evidence: [],
        truncated: false,
      };
    }

    return { available: true, raw, blockId, pageNumber };
  }

  function noteRowPaperIds(row) {
    return [...new Set([
      row?.paperId,
      row?.paper_id,
      row?.linkedPaperId,
      row?.linked_paper_id,
    ].map(canonicalDocumentKey).filter(Boolean))];
  }

  function isNoteAllowedInScope(row, targetPaper, blocked) {
    const ids = noteRowPaperIds(row);
    if (targetPaper) {
      const targetId = canonicalDocumentKey(targetPaper.documentKey);
      return Boolean(targetId) && visible(targetPaper.documentKey, blocked) && ids.includes(targetId);
    }
    if (scopeMode === 'current') {
      const currentId = canonicalDocumentKey(currentDocumentKey);
      return Boolean(currentId) && visible(currentDocumentKey, blocked) && ids.includes(currentId);
    }
    if (scopeMode === 'selected') {
      if (ids.length === 0) return false;
      const primary = canonicalDocumentKey(row?.paperId ?? row?.paper_id ?? '');
      if (primary && (!selected.has(primary) || !visible(primary, blocked))) return false;
      return ids.some((pid) => selected.has(pid) && visible(pid, blocked))
        && !ids.some((pid) => blocked.has(pid));
    }
    // library scope: allow standalone notes (no paperId) and notes linked to non-excluded papers.
    if (ids.length === 0) return true;
    return !ids.some((pid) => blocked.has(pid));
  }

  function normalizeNoteCandidate(row) {
    const type = text(row?.type).toLowerCase() || (row?.kind === 'annotation' ? 'highlight' : 'standalone');
    const isAnnotation = row?.kind === 'annotation' || type === 'highlight' || type === 'area';
    const noteId = text(row?.noteId || row?.id);
    if (!noteId) return null;
    const paperId = canonicalDocumentKey(row?.paperId ?? row?.paper_id ?? '');
    const linkedPaperId = canonicalDocumentKey(row?.linkedPaperId ?? row?.linked_paper_id ?? '');
    const rawPage = row?.pageNumber ?? row?.pdf_page_number;
    const pageNumber = Number.isInteger(Number(rawPage)) && Number(rawPage) >= 1
      ? Number(rawPage)
      : Number.isInteger(row?.pageIndex) && row.pageIndex >= 0
        ? row.pageIndex + 1
        : null;
    const title = text(row?.title);
    const excerpt = text(row?.excerpt);
    const body = text(row?.comment ?? row?.contentText ?? row?.content_text ?? row?.content ?? row?.text);
    return {
      noteId,
      kind: isAnnotation ? 'annotation' : 'note',
      type,
      paperId: paperId || null,
      linkedPaperId: linkedPaperId || null,
      title: title || null,
      pageNumber,
      pageIndex: pageNumber != null ? pageNumber - 1 : null,
      excerpt: excerpt || null,
      text: body,
      color: text(row?.color ?? row?.highlightColor ?? row?.highlight_color) || null,
      updatedAt: Number(row?.updatedAt ?? row?.updated_at ?? 0) || 0,
    };
  }

  async function queryNotesAndAnnotations(args, targetPaper, blocked, signal) {
    const query = cleanQuery(args.query);
    if (args.query !== undefined && query.length > 2000) return invalid('query 不能超过 2000 字符。');
    const kind = text(args.kind) || 'all';
    if (!['all', 'notes', 'annotations'].includes(kind)) return invalid('kind 必须为 all、notes 或 annotations。');
    const limit = integer(args.limit, 8, 1, 15);
    const queryLower = query.toLowerCase();

    const matchesKindAndQuery = (item) => {
      if (kind === 'notes' && item.kind !== 'note') return false;
      if (kind === 'annotations' && item.kind !== 'annotation') return false;
      if (!queryLower) return true;
      const haystack = `${item.title ?? ''} ${item.excerpt ?? ''} ${item.text ?? ''}`.toLowerCase();
      return haystack.includes(queryLower)
        || queryLower.split(/\s+/).filter((t) => t.length >= 2).some((token) => haystack.includes(token));
    };

    let available = false;
    let rawRows = [];

    if (deps.notesSnapshot !== undefined) {
      available = true;
      const list = Array.isArray(deps.notesSnapshot)
        ? deps.notesSnapshot
        : [
          ...(Array.isArray(deps.notesSnapshot?.notes) ? deps.notesSnapshot.notes : []),
          ...(Array.isArray(deps.notesSnapshot?.annotations)
            ? deps.notesSnapshot.annotations.map((ann) => ({ ...ann, kind: 'annotation' }))
            : []),
        ];
      rawRows = list;
    } else if (typeof deps.searchNotesAndAnnotations === 'function') {
      available = true;
      const res = await withSignal(() => deps.searchNotesAndAnnotations({
        query,
        kind,
        paperId: targetPaper?.paperId ?? null,
        allowedPaperIds: scopeMode === 'selected' ? [...selected] : scopeMode === 'current' ? [canonicalDocumentKey(currentDocumentKey)] : null,
        limit,
      }), signal);
      rawRows = Array.isArray(res)
        ? res
        : [
          ...(Array.isArray(res?.notes) ? res.notes : []),
          ...(Array.isArray(res?.annotations) ? res.annotations.map((ann) => ({ ...ann, kind: 'annotation' })) : []),
        ];
    } else {
      const dbResult = readDb('notes', (db) => {
        if (!hasTable(db, 'notes')) return { available: false, rows: [] };
        const { keywordNotes } = require('./noteSearch.cjs');
        const rows = [];
        const seenIds = new Set();
        const pushRows = (items) => {
          for (const row of items) {
            if (!row?.id || seenIds.has(row.id)) continue;
            seenIds.add(row.id);
            rows.push(row);
          }
        };
        const scopedPaperIds = targetPaper
          ? [targetPaper.paperId]
          : scopeMode === 'current'
            ? [canonicalDocumentKey(currentDocumentKey)].filter(Boolean)
            : scopeMode === 'selected'
              ? [...selected].filter((id) => !blocked.has(id))
              : [];

        if (scopedPaperIds.length > 0 && scopedPaperIds.length <= 15) {
          for (const pid of scopedPaperIds) {
            if (kind !== 'notes' && !query) {
              const candidates = aliases(pid);
              const ph = candidates.map(() => '?').join(', ');
              const anns = db.prepare(`
                SELECT * FROM notes
                WHERE deleted_at IS NULL AND type IN ('highlight', 'area') AND paper_id IN (${ph})
                ORDER BY COALESCE(pdf_page_number, 0), created_at
                LIMIT ?
              `).all(...candidates, limit * 2);
              pushRows(anns);
            }
            const kw = keywordNotes(db, { query, paperId: pid, limit: Math.min(50, limit * 3) });
            pushRows(kw.rows ?? []);
          }
        } else {
          const kw = keywordNotes(db, {
            query,
            paperId: targetPaper?.paperId || undefined,
            limit: Math.min(80, Math.max(limit * 4, 24)),
          });
          pushRows(kw.rows ?? []);
        }
        return { available: true, rows };
      }, null);

      if (dbResult) {
        available = dbResult.available;
        rawRows = dbResult.rows;
      } else if (deps.knowledgeService && (typeof deps.knowledgeService.searchNotes === 'function' || typeof deps.knowledgeService.listAnnotations === 'function')) {
        available = true;
        const rows = [];
        if (kind !== 'annotations' && typeof deps.knowledgeService.searchNotes === 'function') {
          const res = await withSignal(() => deps.knowledgeService.searchNotes({
            query,
            paperId: targetPaper?.paperId || (scopeMode === 'current' ? canonicalDocumentKey(currentDocumentKey) : undefined),
            mode: 'keyword',
            limit: Math.min(50, limit * 2),
          }), signal);
          rows.push(...(res?.notes ?? []));
        }
        if (kind !== 'notes' && typeof deps.knowledgeService.listAnnotations === 'function') {
          const annTargets = targetPaper
            ? [targetPaper.paperId]
            : scopeMode === 'current'
              ? [canonicalDocumentKey(currentDocumentKey)].filter(Boolean)
              : scopeMode === 'selected'
                ? [...selected].filter((id) => !blocked.has(id)).slice(0, 10)
                : [];
          for (const pid of annTargets) {
            const res = await withSignal(() => deps.knowledgeService.listAnnotations({
              paperId: pid,
              limit: Math.min(50, limit * 2),
            }), signal);
            rows.push(...(res?.annotations ?? []).map((ann) => ({ ...ann, paperId: ann.paperId ?? pid, kind: 'annotation' })));
          }
        }
        rawRows = rows;
      }
    }

    if (!available) {
      return { available: false, candidates: [], limit, query };
    }

    const seen = new Set();
    const candidates = [];
    for (const raw of rawRows) {
      const normalized = normalizeNoteCandidate(raw);
      if (!normalized || seen.has(`${normalized.kind}:${normalized.noteId}`)) continue;
      if (!isNoteAllowedInScope(raw, targetPaper, blocked)) continue;
      if (!matchesKindAndQuery(normalized)) continue;
      seen.add(`${normalized.kind}:${normalized.noteId}`);
      candidates.push(normalized);
    }
    return { available: true, candidates, limit, query };
  }

  function readGraphNeighborsDirect(paper, options, blocked) {
    const limit = options.limit;
    const libraryData = readDb('library', (db) => {
      if (!hasTable(db, 'papers')) return null;
      const paperCols = new Set(db.prepare('PRAGMA table_info(papers)').all().map((c) => c.name));
      const paperRows = db.prepare(`
        SELECT id, title,
          ${paperCols.has('doi') ? 'doi' : 'NULL AS doi'},
          ${paperCols.has('year') ? 'year' : 'NULL AS year'},
          ${paperCols.has('rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled'}
        FROM papers
      `).all();
      const authorsByPaper = new Map();
      if (hasTable(db, 'authors')) {
        for (const row of db.prepare('SELECT paper_id AS paperId, name FROM authors ORDER BY paper_id, sort_order').all()) {
          const name = text(row.name);
          if (!name) continue;
          const list = authorsByPaper.get(row.paperId) ?? [];
          list.push(name);
          authorsByPaper.set(row.paperId, list);
        }
      }
      const paperById = new Map();
      for (const row of paperRows) {
        paperById.set(row.id, {
          paperId: row.id,
          title: row.title || row.id,
          doi: text(row.doi) || null,
          year: row.year ?? null,
          ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Number(row.ragEnabled) !== 0,
          authors: authorsByPaper.get(row.id) ?? [],
        });
      }
      const target = paperById.get(paper.paperId);
      if (!target) return null;

      const cites = [];
      const citedBy = [];
      if (options.includeCitations && hasTable(db, 'paper_references')) {
        const byDoi = new Map();
        const byTitle = new Map();
        for (const item of paperById.values()) {
          if (item.doi) byDoi.set(item.doi.toLowerCase(), item);
          if (item.title) byTitle.set(item.title.toLowerCase(), item);
        }
        const matchRef = (ref) => {
          const doiKey = text(ref.doi).toLowerCase();
          if (doiKey && byDoi.has(doiKey)) return { matched: byDoi.get(doiKey), matchedByDoi: true };
          const titleKey = text(ref.title).toLowerCase();
          if (titleKey && byTitle.has(titleKey)) return { matched: byTitle.get(titleKey), matchedByDoi: false };
          return null;
        };
        const targetRefs = db.prepare('SELECT doi, title FROM paper_references WHERE paper_id = ? ORDER BY seq').all(paper.paperId);
        const citesSeen = new Set();
        for (const ref of targetRefs) {
          const hit = matchRef(ref);
          if (!hit || hit.matched.paperId === paper.paperId || citesSeen.has(hit.matched.paperId)) continue;
          citesSeen.add(hit.matched.paperId);
          cites.push({ ...hit.matched, matchedByDoi: hit.matchedByDoi });
          if (cites.length >= limit) break;
        }
        const allOtherRefs = db.prepare('SELECT paper_id AS paperId, doi, title FROM paper_references WHERE paper_id != ? ORDER BY paper_id, seq').all(paper.paperId);
        const citedBySeen = new Set();
        for (const ref of allOtherRefs) {
          if (citedBySeen.has(ref.paperId)) continue;
          const hit = matchRef(ref);
          if (!hit || hit.matched.paperId !== paper.paperId) continue;
          const sourcePaper = paperById.get(ref.paperId);
          if (!sourcePaper) continue;
          citedBySeen.add(ref.paperId);
          citedBy.push({ ...sourcePaper, matchedByDoi: hit.matchedByDoi });
          if (citedBy.length >= limit) break;
        }
      }

      const coAuthors = [];
      if (options.includeCoAuthors && target.authors.length > 0) {
        const targetAuthors = new Set(target.authors.map((name) => name.toLowerCase()));
        for (const other of paperById.values()) {
          if (other.paperId === target.paperId) continue;
          const sharedAuthors = other.authors.filter((name) => targetAuthors.has(name.toLowerCase()));
          if (sharedAuthors.length > 0) {
            coAuthors.push({ ...other, sharedAuthors: [...new Set(sharedAuthors)] });
            if (coAuthors.length >= limit) break;
          }
        }
      }

      return { target, paperById, cites, citedBy, coAuthors };
    }, null);

    if (!libraryData) return null;

    const semanticNeighbors = [];
    if (options.includeSemantic) {
      readDb('rag', (ragDb) => {
        if (!hasTable(ragDb, 'rag_document_vectors')) return;
        const { listDocumentSimilarities } = require('./rag/retrieval.cjs');
        const modelRow = ragDb.prepare(`
          SELECT embedding_model_key AS modelKey, COUNT(*) AS n
          FROM rag_document_vectors
          GROUP BY embedding_model_key
          ORDER BY n DESC
          LIMIT 1
        `).get();
        const modelKey = text(modelRow?.modelKey);
        if (!modelKey) return;
        const activeKeys = [...new Set(
          [...libraryData.paperById.values()]
            .filter((item) => item.ragEnabled !== false && !blocked.has(item.paperId))
            .flatMap((item) => aliases(item.paperId)),
        )];
        if (activeKeys.length < 2) return;
        const edges = listDocumentSimilarities(ragDb, {
          documentKeys: activeKeys,
          embeddingModelKey: modelKey,
          strategy: 'mutual-knn',
          k: Math.min(20, Math.max(8, limit)),
          minCenteredCosine: 0.15,
          bridge: true,
        });
        const targetKeys = new Set(aliases(paper.paperId));
        for (const edge of edges.sort((a, b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0))) {
          if (!targetKeys.has(edge.sourceDocumentKey) && !targetKeys.has(edge.targetDocumentKey)) continue;
          const otherKey = targetKeys.has(edge.sourceDocumentKey) ? edge.targetDocumentKey : edge.sourceDocumentKey;
          const neighbor = libraryData.paperById.get(canonicalDocumentKey(otherKey));
          if (!neighbor || neighbor.paperId === paper.paperId) continue;
          semanticNeighbors.push({
            ...neighbor,
            similarity: Number(edge.similarity) || 0,
            isBridge: Boolean(edge.isBridge),
          });
          if (semanticNeighbors.length >= limit) break;
        }
      }, null);
    }

    const customRelations = [];
    if (options.includeCustomRelations && appPaths.dataDir) {
      try {
        const { listCustomRelations } = require('./knowledgeGraphCommands.cjs');
        const relations = listCustomRelations(appPaths, { readOnly: true });
        const targetNodeId = `paper:${paper.paperId}`;
        for (const rel of relations) {
          const isSource = rel.source === targetNodeId || rel.source === paper.paperId;
          const isTarget = rel.target === targetNodeId || rel.target === paper.paperId;
          if (!isSource && !isTarget) continue;
          const otherNodeId = isSource ? rel.target : rel.source;
          const neighborPaper = otherNodeId.startsWith('paper:')
            ? libraryData.paperById.get(otherNodeId.slice('paper:'.length))
            : null;
          customRelations.push({
            id: rel.id,
            direction: isSource ? 'outgoing' : 'incoming',
            label: rel.label,
            description: rel.description || null,
            weight: rel.weight ?? null,
            targetNodeId: otherNodeId,
            ...(neighborPaper ? { neighborPaper } : {}),
          });
          if (customRelations.length >= limit) break;
        }
      } catch {
        // Custom relations file is optional in read-only fallback mode.
      }
    }

    const linkedNotes = [];
    if (options.includeNotes && includeNotesTool) {
      readDb('notes', (notesDb) => {
        if (!hasTable(notesDb, 'notes')) return;
        const { buildPaperNotesPredicate } = require('./noteSearch.cjs');
        const pred = buildPaperNotesPredicate(notesDb, paper.paperId);
        const rows = notesDb.prepare(`
          SELECT id, title, type, page_kind AS pageKind, updated_at AS updatedAt
          FROM notes
          WHERE deleted_at IS NULL AND ${pred.sql}
          ORDER BY updated_at DESC
          LIMIT ?
        `).all(...pred.params, limit);
        for (const row of rows) {
          linkedNotes.push({
            noteId: row.id,
            title: row.title || '',
            type: row.type || 'standalone',
            pageKind: row.pageKind || null,
            updatedAt: Number(row.updatedAt) || 0,
          });
        }
      }, null);
    }

    return {
      paper: libraryData.target,
      citations: { cites: libraryData.cites, citedBy: libraryData.citedBy },
      semanticNeighbors,
      customRelations,
      coAuthors: libraryData.coAuthors,
      linkedNotes,
    };
  }

  async function graphNeighbors(args, paper, blocked, signal) {
    const limit = integer(args.limit, 10, 1, 20);
    const options = {
      includeCitations: args.includeCitations !== false,
      includeSemantic: args.includeSemantic !== false,
      includeCustomRelations: args.includeCustomRelations !== false,
      includeCoAuthors: args.includeCoAuthors !== false,
      includeNotes: Boolean(args.includeNotes === true && includeNotesTool),
      limit,
    };

    const snap = snapshotObject(deps.graphSnapshot, paper);
    if (snap) return { available: true, raw: snap, limit };
    if (typeof deps.getPaperGraphNeighbors === 'function') {
      const raw = await withSignal(() => deps.getPaperGraphNeighbors({ paperId: paper.paperId, ...options }), signal);
      return raw ? { available: true, raw, limit } : { available: false, raw: null, limit };
    }
    if (paperExists(paper) && typeof service()?.getPaperGraphNeighbors === 'function') {
      const raw = await withSignal(() => service().getPaperGraphNeighbors({ paperId: paper.paperId, ...options }), signal);
      return raw ? { available: true, raw, limit } : { available: false, raw: null, limit };
    }
    if (paperExists(paper)) {
      const direct = readGraphNeighborsDirect(paper, options, blocked);
      return direct ? { available: true, raw: direct, limit } : { available: false, raw: null, limit };
    }
    return { available: false, raw: null, limit };
  }

  /**
   * @param {string} name
   * @param {any} [args]
   * @param {any} [options]
   */
  async function execute(name, args = {}, options = {}) {
    const signal = options.signal && deps.signal
      ? AbortSignal.any([options.signal, deps.signal]) : options.signal ?? deps.signal;
    if (signal?.aborted) throw abortError();
    if (closed) return { error: 'TOOLBOX_CLOSED', message: '只读检索工具箱已关闭。' };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid('工具参数必须为对象。');
    if (!TOOL_SPECS.some(([toolName]) => toolName === name)) return { error: 'UNKNOWN_TOOL', message: '未知的只读检索工具。' };
    if (name === 'list_scope_papers' && scopeMode === 'current') return scopeDenied();
    if (name === 'get_paper_graph_neighbors' && (scopeMode !== 'library' || !includeGraphTool)) return scopeDenied();
    if (name === 'search_notes_and_annotations' && !includeNotesTool) {
      return { error: 'TOOL_DISABLED', message: '当前问答未启用用户笔记与批注检索工具。' };
    }
    if (name === 'read_paper_figure' && !includeFigureTool) {
      return { error: 'TOOL_DISABLED', message: '当前问答未启用图表读取工具。' };
    }
    for (const field of ['query', 'paperRef', 'citationId', 'author', 'categoryId', 'blockId', 'kind']) {
      if (args[field] !== undefined && typeof args[field] !== 'string') return invalid(`${field} 必须为字符串。`);
    }
    if (args.paperRefs !== undefined && (!Array.isArray(args.paperRefs)
      || args.paperRefs.some((ref) => typeof ref !== 'string' || !ref.trim()))) return invalid('paperRefs 必须为文献编号数组。');
    try {
      if (name === 'search_evidence') return await search(args, signal);
      if (name === 'search_notes_and_annotations') {
        const targetPaper = args.paperRef !== undefined && text(args.paperRef)
          ? assertPaperAllowed(args.paperRef)
          : (scopeMode === 'current' ? assertPaperAllowed(currentDocumentKey) : null);
        if (args.paperRef !== undefined && text(args.paperRef) && !targetPaper) return scopeDenied();
        if (scopeMode === 'current' && !targetPaper) return scopeDenied();
        const { response, excluded } = await guarded(async (blocked) => {
          if (targetPaper && !visible(targetPaper.documentKey, blocked)) return scopeDenied();
          return queryNotesAndAnnotations(args, targetPaper, blocked, signal);
        }, signal);
        if (targetPaper && !visible(targetPaper.documentKey, excluded)) return scopeDenied();
        if (response?.error) return response;
        if (!response?.available) {
          return {
            available: false,
            notes: [],
            annotations: [],
            evidence: [],
            truncated: false,
            message: '笔记库不可用或暂无匹配的笔记与批注。',
          };
        }
        const notes = [];
        const annotations = [];
        const evidence = [];
        let remaining = 2200;
        let truncated = false;
        const limit = response.limit;
        for (const item of response.candidates) {
          if (evidence.length >= limit) {
            truncated = true;
            break;
          }
          if (!isNoteAllowedInScope(item, targetPaper, excluded)) continue;
          const combined = [item.title, item.excerpt, item.text].filter(Boolean).join('\n');
          const overhead = 48;
          const budget = Math.min(registry.getBudget().remainingEvidenceTokens, remaining - overhead);
          if (budget <= 0) { truncated = true; break; }
          let trimmedText = trimToTokens(combined, budget);
          if (!trimmedText && combined.length > 0) { truncated = true; break; }
          const previewEntry = {
            citationId: item.kind === 'annotation' ? 'ANN999' : 'N999',
            alreadySeen: false,
            kind: item.kind,
            noteId: item.noteId,
            paperId: item.paperId,
            title: item.title,
            type: item.type,
            pageNumber: item.pageNumber,
            ...(item.color ? { color: item.color } : {}),
            text: trimmedText,
          };
          let estimatedCost = estimateTokens(JSON.stringify(previewEntry));
          if (estimatedCost > remaining) {
            const shellCost = estimateTokens(JSON.stringify({ ...previewEntry, text: '' }));
            const maxBodyTokens = Math.min(budget, remaining - shellCost);
            if (maxBodyTokens <= 0) { truncated = true; break; }
            trimmedText = trimToTokens(combined, maxBodyTokens);
            if (!trimmedText && combined.length > 0) { truncated = true; break; }
            estimatedCost = estimateTokens(JSON.stringify({ ...previewEntry, text: trimmedText }));
            if (estimatedCost > remaining) { truncated = true; break; }
          }
          truncated ||= trimmedText.length < combined.length;
          const registered = registry.registerNoteEvidence({
            ...item,
            text: trimmedText,
          });
          if (registered.error) { truncated = true; break; }
          const entry = {
            citationId: registered.citationId,
            alreadySeen: registered.alreadySeen,
            kind: item.kind,
            noteId: item.noteId,
            paperId: item.paperId,
            title: item.title,
            type: item.type,
            pageNumber: item.pageNumber,
            ...(item.color ? { color: item.color } : {}),
            ...(registered.alreadySeen
              ? { snippetPreview: registered.citation.previewText }
              : { text: trimmedText }),
          };
          const cost = estimateTokens(JSON.stringify(entry));
          remaining = Math.max(0, remaining - cost);
          evidence.push(entry);
          if (item.kind === 'annotation') annotations.push(entry);
          else notes.push(entry);
        }
        return {
          available: true,
          notes,
          annotations,
          evidence,
          truncated,
          sourceNotice: '以上 [N*]/[ANN*] 条目为用户笔记或批注，不等同于论文原文实验结论，引用时请与论文证据 [S*] 明确区分。',
          ...(truncated ? { message: '笔记与批注结果已截断；请缩小查询范围或指定文献。' } : {}),
        };
      }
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
      const paper = anchor ? assertPaperAllowed(anchor.documentKey) : assertPaperAllowed(args.paperRef);
      if (!paper) return scopeDenied();
      const { response, excluded } = await guarded(async (blocked) => {
        if (!visible(paper.documentKey, blocked)) return scopeDenied();
        if (name === 'get_paper_outline') return outline(args, paper, signal);
        if (name === 'lookup_references') return references(args, paper, signal);
        if (name === 'read_paper_pages') return readPages(args, paper, blocked, signal);
        if (name === 'read_paper_figure') return readFigure(args, paper, signal);
        if (name === 'get_paper_graph_neighbors') return graphNeighbors(args, paper, blocked, signal);
        return deps.ragStore.getChunkContext({
          documentKey: anchor.documentKey, sourceType: anchor.sourceType, chunkId: anchor.chunkId,
          before: integer(args.before, 2, 0, 4), after: integer(args.after, 2, 0, 4),
          excludedDocumentKeys: excludedKeys(blocked),
        });
      }, signal);
      if (!visible(paper.documentKey, excluded)) return scopeDenied();
      if (response?.error) return response;
      if (name === 'get_paper_outline') return boundedMetadata(response, 'sections');
      if (name === 'read_paper_figure') {
        if (!response.raw) return response;
        const raw = response.raw;
        const caption = text(raw.caption);
        const tableText = text(raw.tableText);
        const type = text(raw.type) || 'image';
        const evidenceKind = raw.evidenceKind || (type === 'table' ? 'table' : 'image');
        const resolvedPageIndex = Number.isInteger(raw.pageIndex) && raw.pageIndex >= 0
          ? raw.pageIndex
          : Number.isInteger(raw.pageNumber) && raw.pageNumber >= 1
            ? raw.pageNumber - 1
            : response.pageNumber != null
              ? response.pageNumber - 1
              : null;
        const resolvedPageNumber = resolvedPageIndex != null ? resolvedPageIndex + 1 : response.pageNumber;
        const computedBlockId = text(raw.blockId) || response.blockId || (resolvedPageNumber ? `page-${resolvedPageNumber}-figure` : 'figure');
        const textParts = [];
        if (caption) textParts.push(`Caption: ${caption}`);
        if (tableText && tableText !== caption) textParts.push(`Table:\n${tableText}`);
        const combinedText = textParts.join('\n\n') || text(raw.note) || `${type} (${computedBlockId})`;
        const ev = evidenceResponse([{
          documentKey: paper.documentKey,
          paperId: paper.paperId,
          paperTitle: raw.paperTitle || paper.title,
          sourceType: 'mineru-markdown',
          chunkId: `figure:${computedBlockId}`,
          blockId: computedBlockId,
          pageIndex: resolvedPageIndex,
          evidenceKind,
          text: combinedText,
          channels: ['figure'],
        }], 2000, excluded);

        let imageAttached = false;
        let imageNote = text(raw.note);
        if (args.includeImage === true && raw.imageAvailable && typeof raw.base64 === 'string' && raw.base64) {
          if (supportsVision && attachedFigureImages < MAX_FIGURE_IMAGES_PER_TURN) {
            attachedFigureImages += 1;
            const mimeType = text(raw.mimeType) || 'image/png';
            pendingImages.push({
              mimeType,
              dataUrl: `data:${mimeType};base64,${raw.base64}`,
              paperId: paper.paperId,
              blockId: computedBlockId,
              pageNumber: resolvedPageNumber,
              caption: trimToTokens(caption, 120),
            });
            imageAttached = true;
            imageNote = '图像已附带至下一轮视觉输入。';
          } else if (!supportsVision) {
            imageNote = '当前模型未启用视觉能力，仅返回图注与解析文本。';
          } else {
            imageNote = `单次问答最多附带 ${MAX_FIGURE_IMAGES_PER_TURN} 张图表图像，已仅返回图注与解析文本。`;
          }
        }
        const mappedPaper = registry.registerPaper(paper);
        return {
          available: true,
          found: true,
          paperId: paper.paperId,
          paperRef: mappedPaper?.paperRef ?? null,
          blockId: computedBlockId,
          pageNumber: resolvedPageNumber,
          type,
          evidenceKind,
          caption: trimToTokens(caption, 280),
          hasTableText: Boolean(tableText),
          imageAvailable: Boolean(raw.imageAvailable),
          imageAttached,
          ...(imageNote ? { note: imageNote } : {}),
          ...ev,
        };
      }
      if (name === 'get_paper_graph_neighbors') {
        if (!response.available || !response.raw) {
          return {
            available: false,
            reason: 'graph-unavailable',
            paperId: paper.paperId,
            citations: { cites: [], citedBy: [] },
            semanticNeighbors: [],
            customRelations: [],
            coAuthors: [],
            linkedNotes: [],
            neighbors: [],
            truncated: false,
          };
        }
        const raw = response.raw;
        const limit = response.limit;
        const mapNeighborPaper = (item) => {
          if (!item || typeof item !== 'object') return null;
          const id = canonicalDocumentKey(item.paperId || item.id || item.documentKey || '');
          if (!id || !visible(id, excluded)) return null;
          const mapped = registry.registerPaper({
            paperId: id,
            documentKey: item.documentKey || `native-library:${id}`,
            title: item.title,
          });
          return {
            paperRef: mapped?.paperRef ?? null,
            paperId: id,
            title: item.title ?? '',
            year: item.year ?? null,
            ...(item.matchedByDoi !== undefined ? { matchedByDoi: Boolean(item.matchedByDoi) } : {}),
            ...(item.similarity !== undefined ? { similarity: Number(item.similarity) || 0 } : {}),
            ...(item.isBridge !== undefined ? { isBridge: Boolean(item.isBridge) } : {}),
            ...(Array.isArray(item.sharedAuthors) ? { sharedAuthors: item.sharedAuthors } : {}),
          };
        };
        const cites = (raw.citations?.cites ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const citedBy = (raw.citations?.citedBy ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const semanticNeighbors = (raw.semanticNeighbors ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const coAuthors = (raw.coAuthors ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const customRelations = (raw.customRelations ?? []).filter((rel) => {
          if (!rel || typeof rel !== 'object') return false;
          if (rel.neighborPaper) {
            return Boolean(mapNeighborPaper(rel.neighborPaper));
          }
          const targetNode = text(rel.targetNodeId);
          if (targetNode.startsWith('paper:')) {
            return visible(targetNode.slice('paper:'.length), excluded);
          }
          return true;
        }).slice(0, limit).map((rel) => ({
          id: rel.id,
          direction: rel.direction,
          label: rel.label,
          description: rel.description ?? null,
          targetNodeId: rel.targetNodeId,
          ...(rel.neighborPaper ? { neighborPaper: mapNeighborPaper(rel.neighborPaper) } : {}),
        }));
        const linkedNotes = args.includeNotes === true && includeNotesTool
          ? (raw.linkedNotes ?? []).slice(0, limit)
          : [];
        const flatNeighbors = [
          ...cites.map((item) => ({ relation: 'cites', ...item })),
          ...citedBy.map((item) => ({ relation: 'citedBy', ...item })),
          ...semanticNeighbors.map((item) => ({ relation: 'semantic', ...item })),
          ...coAuthors.map((item) => ({ relation: 'coAuthor', ...item })),
          ...customRelations.map((rel) => ({
            relation: 'custom',
            label: rel.label,
            direction: rel.direction,
            paperId: rel.neighborPaper?.paperId ?? null,
            paperRef: rel.neighborPaper?.paperRef ?? null,
            title: rel.neighborPaper?.title ?? rel.targetNodeId,
          })),
        ];
        const targetMapped = registry.registerPaper(paper);
        const payload = {
          available: true,
          paper: {
            paperRef: targetMapped?.paperRef ?? null,
            paperId: paper.paperId,
            title: raw.paper?.title ?? paper.title ?? '',
            year: raw.paper?.year ?? null,
          },
          citations: { cites, citedBy },
          semanticNeighbors,
          customRelations,
          coAuthors,
          linkedNotes,
          neighbors: flatNeighbors,
        };
        if (estimateTokens(JSON.stringify(payload)) <= 2500) {
          return payload;
        }
        const trimBuckets = [
          () => payload.neighbors,
          () => payload.citations.cites,
          () => payload.citations.citedBy,
          () => payload.semanticNeighbors,
          () => payload.coAuthors,
          () => payload.customRelations,
          () => payload.linkedNotes,
        ];
        let trimmed = false;
        while (estimateTokens(JSON.stringify(payload)) > 2500) {
          let removedAny = false;
          for (const getList of trimBuckets) {
            const list = getList();
            if (list.length > 0) {
              list.pop();
              removedAny = true;
              trimmed = true;
              if (estimateTokens(JSON.stringify(payload)) <= 2500) break;
            }
          }
          if (!removedAny) break;
        }
        return trimmed
          ? { ...payload, truncated: true, message: '图谱邻域结果已截断；请缩小查询范围或降低 limit。' }
          : payload;
      }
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
    drainPendingImages,
    getToolDefinitions: () => getToolDefinitions({
      scopeMode,
      includeNotes: includeNotesTool,
      includeFigure: includeFigureTool,
      includeGraph: includeGraphTool,
    }),
  };
}

module.exports = { createQaRetrievalToolbox, getToolDefinitions };
