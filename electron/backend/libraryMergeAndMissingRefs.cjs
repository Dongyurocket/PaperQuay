'use strict';

const fs = require('node:fs');
const { hashFile } = require('./utils.cjs');
const { isManagedPath, isRealManagedFilePathSync } = require('./pdfAssetGovernance.cjs');
const { samePath } = require('../shared/pathUtils.cjs');
const { createHash } = require('node:crypto');
const { normalizeDoi, normalizeTitleForDuplicate } = require('../shared/libraryDomain.cjs');
const { extractArxivId, titleSimilarity } = require('./libraryMetadata.cjs');
const { parseReference } = require('./mineruReferenceExtractor.cjs');
const { withTransaction } = require('./nodeSqlite.cjs');
const { withPaperRagLocks } = require('./mineruCacheCommands.cjs');
const { invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const pdfStore = require('./pdfAttachmentStore.cjs');

function identities(row) {
  const doi = normalizeDoi(row.doi);
  const arxiv = [row.arxivId, row.url, doi, row.unstructured, row.title].map(extractArxivId).find(Boolean);
  const title = normalizeTitleForDuplicate(row.title);
  return [doi && 'doi:' + doi, arxiv && 'arxiv:' + arxiv, title && 'title:' + title].filter(Boolean);
}

function authorNames(raw) {
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const names = JSON.parse(raw);
      if (Array.isArray(names)) return names.filter(name => typeof name === 'string');
    } catch { /* Legacy plain text */ }
  }
  return raw.split(/\s*;\s*/).filter(Boolean);
}

function listMissingCitedPapers(store, { minCitations = 2, limit = Infinity } = {}) {
  const papers = store.getDatabase().prepare('SELECT id, title, doi, url, arxiv_id AS arxivId FROM papers').all();
  const local = new Set(papers.flatMap(identities));
  const titles = new Map(papers.map(row => [row.id, row.title]));
  const groups = new Map();
  const refs = store.loadAllReferences().map(row => {
    const parsed = row.unstructured ? parseReference(row.unstructured) : null;
    const ref = {
      ...row, title: row.title || parsed?.title, doi: normalizeDoi(row.doi || parsed?.doi),
      year: Number(row.year) || parsed?.year || null, arxivId: extractArxivId(row.arxivId) || parsed?.arxivId,
      authors: row.authors ? authorNames(row.authors) : parsed?.authors ?? [],
    };
    return { ref, keys: identities(ref) };
  });
  const aliases = new Map();
  // Resolve title-only citations against uniquely identified works regardless of input order.
  for (const { keys } of refs) {
    for (const alias of keys.slice(1)) {
      if (!aliases.has(alias)) aliases.set(alias, keys[0]);
      else if (aliases.get(alias) !== keys[0]) aliases.set(alias, null);
    }
  }
  for (const { keys } of refs) {
    if (keys.some(id => local.has(id))) local.add(aliases.get(keys[0]) || keys[0]);
  }
  for (const { ref, keys } of refs) {
    const key = aliases.get(keys[0]) || keys[0];
    if (!key || local.has(key) || keys.some(id => local.has(id))) continue;
    if (!groups.has(key)) groups.set(key, {
      key, title: '', authors: [], year: null, doi: null, arxivId: null,
      citationCount: 0, citingPaperIds: [], citingPaperTitles: [],
    });
    const group = groups.get(key);
    group.title ||= ref.title || '';
    group.year ||= ref.year;
    group.doi ||= ref.doi || null;
    group.arxivId ||= ref.arxivId || null;
    if (ref.authors.length > group.authors.length) group.authors = ref.authors;
    if (!group.citingPaperIds.includes(ref.paperId)) {
      group.citingPaperIds.push(ref.paperId);
      group.citingPaperTitles.push(titles.get(ref.paperId));
      group.citationCount++;
    }
  }
  return [...groups.values()].filter(item => item.citationCount >= minCitations)
    .sort((a, b) => b.citationCount - a.citationCount || a.key.localeCompare(b.key)).slice(0, limit);
}

function findDuplicatePapers(db, { titleThreshold = 0.90 } = {}) {
  const papers = db.prepare(`SELECT p.*, s.mineru_status,
    (SELECT COUNT(*) FROM attachments a WHERE a.paper_id=p.id) AS attachments,
    (SELECT COUNT(*) FROM authors a WHERE a.paper_id=p.id) AS authors
    FROM papers p LEFT JOIN paper_processing_status s ON p.id=s.paper_id ORDER BY p.id`).all();
  const hashes = db.prepare(`SELECT b.paper_id, lower(a.sha256) AS hash FROM pdf_attachment_bindings b
    JOIN pdf_assets a USING(asset_id) JOIN papers p ON p.id=b.paper_id
    WHERE b.role IN ('original','pdf') AND a.sha256<>''`).all();
  const groups = new Map();
  const paperById = new Map(papers.map(p => [p.id, p]));
  function add(key, id) {
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(id);
  }
  for (const row of hashes) add('sha256:' + row.hash, row.paper_id);
  for (const paper of papers) {
    const doi = normalizeDoi(paper.doi);
    if (doi) add('doi:' + doi, paper.id);
  }
  const clusters = [];
  const assigned = new Set();
  function score(id) {
    const p = paperById.get(id);
    const metadata = [p.doi, p.abstract_text, p.year, p.publication, p.authors, p.publisher, p.arxiv_id, p.url, p.pages];
    return metadata.filter(Boolean).length + p.attachments + (p.mineru_status === 'parsed' ? 4 : 0);
  }
  function cluster(reason, confidence, paperIds) {
    if (paperIds.length < 2) return;
    paperIds.sort();
    const id = createHash('sha256').update(JSON.stringify(paperIds)).digest('hex');
    const suggestedPrimaryId = paperIds.reduce((a, b) => score(a) >= score(b) ? a : b);
    clusters.push({ id, reason, confidence, paperIds, suggestedPrimaryId });
    for (const paperId of paperIds) assigned.add(paperId);
  }
  for (const [key, ids] of groups) {
    cluster(key.split(':')[0], 1, [...ids].filter(id => !assigned.has(id)));
  }
  for (const paper of papers) {
    if (!paper.title || assigned.has(paper.id)) continue;
    const members = [paper.id];
    let confidence = 1;
    for (const other of papers) {
      if (other.id <= paper.id || assigned.has(other.id) || !other.title) continue;
      const similarity = titleSimilarity(paper.title, other.title);
      if (similarity >= titleThreshold) {
        members.push(other.id);
        confidence = Math.min(confidence, similarity);
      }
    }
    cluster('title', confidence, members);
  }
  return clusters;
}

function migrateLinks(db, primary, duplicates) {
  const aliases = new Map();
  for (const id of duplicates) {
    for (const prefix of ['', 'paper:', 'native-library:', 'paper:native-library:']) aliases.set(prefix + id, prefix + primary);
  }
  const remap = value => aliases.get(value) ?? value;
  function rewrite(json) {
    if (!json) return json;
    let changed = false;
    const parsed = JSON.parse(json, (key, value) => {
      if (['paperId', 'linkedPaperId', 'workspaceId', 'documentKey'].includes(key) && aliases.has(value)) {
        changed = true;
        return remap(value);
      }
      if (value?.type === 'paperReference' && aliases.has(value.attrs?.id)) {
        value.attrs.id = remap(value.attrs.id);
        changed = true;
      }
      if (Array.isArray(value) && /paperIds$/i.test(key) && value.some(id => aliases.has(id))) {
        changed = true;
        return [...new Set(value.map(remap))];
      }
      return value;
    });
    return changed ? JSON.stringify(parsed) : json;
  }

  const notes = new Set();
  for (const row of db.prepare('SELECT id,paper_id,linked_paper_id,anchors,content_json FROM linked.notes').all()) {
    const anchors = rewrite(row.anchors);
    const body = rewrite(row.content_json);
    if (!aliases.has(row.paper_id) && !aliases.has(row.linked_paper_id) && anchors === row.anchors && body === row.content_json) continue;
    notes.add(row.id);
    db.prepare(`UPDATE linked.notes SET paper_id=?,linked_paper_id=?,anchors=?,content_json=?,
      updated_at=max(updated_at+1,?) WHERE id=?`)
      .run(remap(row.paper_id), remap(row.linked_paper_id), anchors, body, Date.now(), row.id);
  }
  for (const [id] of aliases) {
    for (const row of db.prepare('SELECT note_id FROM linked.note_paper_links WHERE paper_id=?').all(id)) notes.add(row.note_id);
    db.prepare(`INSERT INTO linked.note_paper_links(note_id,paper_id)
      SELECT note_id,? FROM linked.note_paper_links WHERE paper_id=? ON CONFLICT DO NOTHING`).run(primary, id);
    db.prepare('DELETE FROM linked.note_paper_links WHERE paper_id=?').run(id);
  }
  const sessions = new Set();
  for (const row of db.prepare('SELECT id, workspace_id, scope_paper_ids_json FROM qa_sessions').all()) {
    const scope = JSON.parse(row.scope_paper_ids_json);
    if (!aliases.has(row.workspace_id) && !scope.some(id => aliases.has(id))) continue;
    db.prepare(`UPDATE qa_sessions SET workspace_id=?,scope_paper_ids_json=?,updated_at=max(updated_at+1,?) WHERE id=?`)
      .run(remap(row.workspace_id), JSON.stringify([...new Set(scope.map(remap))]), Date.now(), row.id);
    sessions.add(row.id);
  }
  for (const row of db.prepare('SELECT id,session_id,qa_context_json,citations_json,retrieval_trace_json FROM qa_messages').all()) {
    for (const key of ['qa_context_json', 'citations_json', 'retrieval_trace_json']) {
      const json = rewrite(row[key]);
      if (json === row[key]) continue;
      db.prepare(`UPDATE qa_messages SET ${key}=? WHERE id=?`).run(json, row.id);
      sessions.add(row.session_id);
    }
  }
  let preservedRelations = 0;
  for (const row of db.prepare('SELECT * FROM graph_custom_relations').all()) {
    const source = remap(row.source);
    const target = remap(row.target);
    if (source === row.source && target === row.target) continue;
    const existing = db.prepare('SELECT * FROM graph_custom_relations WHERE source=? AND target=?').get(source, target);
    if (existing) {
      // UNIQUE(source,target) permits one edge. Preserve all colliding labels and provenance.
      const metadata = JSON.parse(existing.metadata_json || 'null') ?? {};
      metadata.mergedRelations = [...(metadata.mergedRelations ?? []), row];
      db.prepare('UPDATE graph_custom_relations SET metadata_json=?,updated_at=max(updated_at+1,?) WHERE id=?')
        .run(JSON.stringify(metadata), Date.now(), existing.id);
      db.prepare('DELETE FROM graph_custom_relations WHERE id=?').run(row.id);
    } else {
      db.prepare('UPDATE graph_custom_relations SET source=?,target=?,updated_at=max(updated_at+1,?) WHERE id=?')
        .run(source, target, Date.now(), row.id);
    }
    preservedRelations++;
  }
  return {
    preservedNotes: notes.size,
    preservedQaSessions: sessions.size,
    preservedRelations,
    migratedNoteIds: [...notes],
  };
}

function migrateMatrixRows(db, primary, duplicate) {
  for (const matrix of db.prepare('SELECT * FROM comparison_matrices').all()) {
    const ids = JSON.parse(matrix.paper_ids);
    if (!ids.includes(duplicate)) continue;
    const rows = db.prepare('SELECT * FROM comparison_matrix_cells WHERE matrix_id=? AND paper_id=?').all(matrix.id, duplicate);
    if (rows.some(row => row.status === 'running')) throw new Error('Matrix extraction in progress');
    for (const row of rows) {
      const existing = db.prepare('SELECT * FROM comparison_matrix_cells WHERE matrix_id=? AND paper_id=? AND column_id=?')
        .get(matrix.id, primary, row.column_id);
      if (existing) {
        if (existing.status === 'running') throw new Error('Matrix extraction in progress');
        if (existing.status !== 'idle' && row.status !== 'idle') throw new Error('Both matrix rows contain evidence. Resolve the conflict before merging.');
        db.prepare('DELETE FROM comparison_matrix_cells WHERE id=?').run(existing.status === 'idle' ? existing.id : row.id);
      }
      db.prepare('UPDATE comparison_matrix_cells SET paper_id=? WHERE id=?').run(primary, row.id);
    }
    db.prepare('UPDATE comparison_matrices SET paper_ids=?,updated_at=? WHERE id=?')
      .run(JSON.stringify([...new Set(ids.map(id => id === duplicate ? primary : id))]), Date.now(), matrix.id);
  }
}

function movePaper(db, primary, duplicate) {
  const fields = ['title','title_zh','year','publication','doi','url','abstract_text','item_type','publisher',
    'institution','report_number','volume','issue','pages','isbn','issn','language','citation_key','tier',
    'user_note','ai_summary','citation','arxiv_id','cited_by_count','references_fetched_at'];
  const assignments = fields.map(key => `${key}=CASE WHEN p.${key} IS NULL OR trim(p.${key})='' THEN d.${key} ELSE p.${key} END`);
  db.prepare(`UPDATE papers AS p SET ${assignments.join(',')}, updated_at=max(p.updated_at+1,?),
    is_favorite=max(p.is_favorite,d.is_favorite), reading_progress=max(p.reading_progress,d.reading_progress),
    last_read_at=coalesce(max(p.last_read_at,d.last_read_at),p.last_read_at,d.last_read_at)
    FROM papers AS d WHERE p.id=? AND d.id=?`).run(Date.now(), primary, duplicate);
  db.prepare(`INSERT INTO paper_categories SELECT ?,category_id,sort_order FROM paper_categories
    WHERE paper_id=? ON CONFLICT DO NOTHING`).run(primary, duplicate);
  db.prepare(`INSERT INTO paper_keywords SELECT ?,keyword,
    (SELECT coalesce(max(sort_order),-1) FROM paper_keywords WHERE paper_id=?) + row_number() OVER (ORDER BY sort_order)
    FROM paper_keywords WHERE paper_id=? AND keyword NOT IN (SELECT keyword FROM paper_keywords WHERE paper_id=?)`)
    .run(primary, primary, duplicate, primary);
  db.prepare(`UPDATE authors AS p SET affiliation=coalesce(nullif(p.affiliation,''),d.affiliation),
    given_name=coalesce(nullif(p.given_name,''),d.given_name),family_name=coalesce(nullif(p.family_name,''),d.family_name),
    orcid=coalesce(nullif(p.orcid,''),d.orcid),ror_id=coalesce(nullif(p.ror_id,''),d.ror_id)
    FROM authors AS d WHERE p.paper_id=? AND d.paper_id=? AND p.name=d.name`).run(primary, duplicate);
  db.prepare(`UPDATE tags AS p SET color=coalesce(p.color,d.color)
    FROM tags AS d WHERE p.paper_id=? AND d.paper_id=? AND p.id=d.id`).run(primary, duplicate);
  for (const table of ['authors', 'tags']) {
    const key = table === 'authors' ? 'name' : 'id';
    db.prepare(`UPDATE ${table} SET paper_id=?,sort_order=sort_order+(SELECT coalesce(max(sort_order),-1)+1 FROM ${table} WHERE paper_id=?)
      WHERE paper_id=? AND ${key} NOT IN (SELECT ${key} FROM ${table} WHERE paper_id=?)`).run(primary, primary, duplicate, primary);
  }
  const statusColumns = new Set(db.prepare('PRAGMA table_info(paper_processing_status)').all().map(col => col.name));
  if (statusColumns.has('page_count')) {
    db.prepare(`INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, page_count, updated_at)
      SELECT ?, mineru_status, mineru_cache_dir, page_count, updated_at
      FROM paper_processing_status WHERE paper_id=? AND (mineru_status='parsed' OR page_count IS NOT NULL)
      ON CONFLICT(paper_id) DO UPDATE SET
        mineru_status=CASE WHEN paper_processing_status.mineru_status='parsed' THEN 'parsed'
          WHEN excluded.mineru_status='parsed' THEN 'parsed' ELSE paper_processing_status.mineru_status END,
        mineru_cache_dir=CASE WHEN paper_processing_status.mineru_status='parsed' THEN paper_processing_status.mineru_cache_dir
          WHEN excluded.mineru_status='parsed' THEN excluded.mineru_cache_dir ELSE paper_processing_status.mineru_cache_dir END,
        page_count=coalesce(paper_processing_status.page_count, excluded.page_count),
        updated_at=CASE WHEN paper_processing_status.mineru_status<>'parsed' AND excluded.mineru_status='parsed'
          THEN excluded.updated_at ELSE max(paper_processing_status.updated_at, excluded.updated_at) END
      WHERE paper_processing_status.mineru_status<>'parsed'
        OR (paper_processing_status.page_count IS NULL AND excluded.page_count IS NOT NULL)`).run(primary, duplicate);
  } else {
    db.prepare(`INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, updated_at)
      SELECT ?, mineru_status, mineru_cache_dir, updated_at
      FROM paper_processing_status WHERE paper_id=? AND mineru_status='parsed'
      ON CONFLICT(paper_id) DO UPDATE SET mineru_status='parsed', mineru_cache_dir=excluded.mineru_cache_dir,
      updated_at=excluded.updated_at WHERE paper_processing_status.mineru_status<>'parsed'`).run(primary, duplicate);
  }
  const primaryOriginals = db.prepare(
    "SELECT id FROM attachments WHERE paper_id=? AND kind='pdf' ORDER BY created_at, id",
  ).all(primary);
  const duplicateOriginals = db.prepare(
    "SELECT id FROM attachments WHERE paper_id=? AND kind='pdf' ORDER BY created_at, id",
  ).all(duplicate);
  if (primaryOriginals.length > 0 && duplicateOriginals.length > 0) {
    // Demote incoming duplicate original PDFs to version-pdf so merging never creates an unguarded multi-PDF state.
    db.prepare("UPDATE attachments SET kind='version-pdf' WHERE paper_id=? AND kind='pdf'").run(duplicate);
    db.prepare(`UPDATE pdf_attachment_bindings SET role='version'
      WHERE paper_id=? AND role IN ('original','pdf')
        AND attachment_id IN (SELECT id FROM attachments WHERE paper_id=? AND kind='version-pdf')`).run(duplicate, duplicate);
  } else if (primaryOriginals.length === 0 && duplicateOriginals.length > 1) {
    db.prepare(`INSERT INTO paper_pdf_sources
      (paper_id, primary_attachment_id, source_revision, source_paused, content_hash, source_status)
      VALUES (?, NULL, 0, 1, NULL, 'ambiguous')
      ON CONFLICT(paper_id) DO UPDATE SET
        primary_attachment_id=NULL, source_revision=0, source_paused=1, content_hash=NULL, source_status='ambiguous'`).run(primary);
  }
  for (const table of ['pdf_attachment_bindings', 'pdf_bookmarks', 'paper_references']) {
    db.prepare(`UPDATE ${table} SET paper_id=? WHERE paper_id=?`).run(primary, duplicate);
  }
  migrateMatrixRows(db, primary, duplicate);
  const result = db.prepare('UPDATE attachments SET paper_id=? WHERE paper_id=?').run(primary, duplicate);
  db.prepare('DELETE FROM papers WHERE id=?').run(duplicate);
  if (primaryOriginals.length === 0 && duplicateOriginals.length === 1) {
    const currentAttachments = db.prepare(
      'SELECT id, kind, content_hash AS contentHash, stored_path AS storedPath, missing FROM attachments WHERE paper_id=? ORDER BY created_at, id',
    ).all(primary);
    pdfStore.createSourceWriter(db)({ id: primary, attachments: currentAttachments });
  }
  return Number(result.changes);
}

// Only consolidate byte-identical managed copies. Keep distinct attachment IDs and every translation.
async function redundantCopies(store, appPaths, primary, duplicates) {
  const settings = store.loadSettings();
  const originals = store.getPaper(primary)?.attachments ?? [];
  const candidates = [];
  for (const id of duplicates) {
    for (const file of store.getPaper(id)?.attachments ?? []) {
      const keep = originals.find(item =>
        item.kind === 'pdf'
        && !item.missing
        && item.contentHash
        && file.contentHash
        && item.contentHash.toLowerCase() === file.contentHash.toLowerCase(),
      );
      if (file.kind !== 'pdf' || !keep || !file.contentHash || samePath(file.storedPath, keep.storedPath)) continue;
      const paths = [file.storedPath, keep.storedPath];
      if (!paths.every(p => /\.pdf$/i.test(p) && isManagedPath(p, settings, appPaths) && isRealManagedFilePathSync(p, settings, appPaths))) continue;
      try {
        const [old, retained] = paths.map(p => fs.lstatSync(p));
        if (!old.isFile() || !retained.isFile() || old.size !== retained.size) continue;
        const hashes = await Promise.all(paths.map(hashFile));
        if (hashes.every(hash => hash.toLowerCase() === file.contentHash.toLowerCase())) candidates.push({ file, keep, old, retained });
      } catch { /* Unverifiable files stay at their original locations. */ }
    }
  }
  return candidates;
}

function unchanged(file, before) {
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  return current && current.ino === before.ino && current.size === before.size && current.ctimeMs === before.ctimeMs;
}

function consolidateCopies(db, candidates) {
  const cleanup = [];
  for (const { file, keep, old, retained } of candidates) {
    if (!unchanged(file.storedPath, old) || !unchanged(keep.storedPath, retained)) continue;
    const attachments = db.prepare('SELECT id,stored_path FROM attachments').all();
    if (!attachments.some(row => row.id === keep.id && row.stored_path === keep.storedPath)) continue;
    if (attachments.some(row => row.id !== file.id && samePath(row.stored_path, file.storedPath))) continue;
    const changed = db.prepare(`UPDATE attachments SET stored_path=?,relative_path=?,file_name=?,missing=0
      WHERE id=? AND stored_path=?`).run(keep.storedPath, keep.relativePath, keep.fileName, file.id, file.storedPath);
    if (!changed.changes) continue;
    db.prepare(`UPDATE pdf_asset_locations SET absolute_path=?,relative_path=? WHERE absolute_path=?
      AND asset_id IN (SELECT asset_id FROM pdf_attachment_bindings WHERE attachment_id=?)`)
      .run(keep.storedPath, keep.relativePath, file.storedPath, file.id);
    if (!db.prepare('SELECT 1 FROM pdf_asset_locations WHERE absolute_path=?').get(file.storedPath)) {
      cleanup.push(() => {
        try {
          if (unchanged(file.storedPath, old) && unchanged(keep.storedPath, retained)) fs.unlinkSync(file.storedPath);
        } catch (error) { console.warn('Merged PDF copy retained', error.message); }
      });
    }
  }
  return cleanup;
}

function createLibraryMergeAndMissingRefs(context) {
  const {
    store,
    appPaths,
    graphSnapshotCache,
    withPaperRagLock,
    ragStore,
    noteIndexer,
    invalidateRagStatusCache,
  } = context;
  function mergeDuplicatePapers({ primaryPaperId, duplicatePaperIds, deleteMergedFiles = false }) {
    const duplicates = [...new Set(duplicatePaperIds)];
    if (!duplicates.length || duplicates.includes(primaryPaperId)) throw new Error('Select distinct papers');
    const ids = [primaryPaperId, ...duplicates];
    return withPaperRagLocks(withPaperRagLock, ids, async () => {
      const copies = deleteMergedFiles ? await redundantCopies(store, appPaths, primaryPaperId, duplicates) : [];
      const db = store.getDatabase();
      db.prepare('ATTACH DATABASE ? AS linked').run(appPaths.notesDatabasePath);
      try {
        const { result, cleanup, migratedNoteIds } = withTransaction(db, () => {
          for (const id of ids) {
            const existingPaper = store.getPaper(id);
            if (!existingPaper) throw new Error(`Paper does not exist: ${id}`);
            pdfStore.assertNotAmbiguous(db, id, existingPaper);
          }
          const { migratedNoteIds: noteIds, ...counts } = migrateLinks(db, primaryPaperId, duplicates);
          let preservedAttachments = 0;
          for (const id of duplicates) preservedAttachments += movePaper(db, primaryPaperId, id);
          return {
            cleanup: consolidateCopies(db, copies),
            migratedNoteIds: noteIds,
            result: { mergedPaperId: primaryPaperId, mergedCount: duplicates.length, preservedAttachments, ...counts },
          };
        });
        for (const remove of cleanup) remove();
        if (ragStore && ragStore.available !== false && typeof ragStore.removeDocumentIndex === 'function') {
          for (const duplicateId of duplicates) {
            try {
              await Promise.resolve(ragStore.removeDocumentIndex({ documentKey: duplicateId }));
            } catch (error) {
              console.warn(`[PaperQuay] Failed to remove RAG index for merged duplicate paper ${duplicateId}.`, error);
            }
          }
        }
        if (noteIndexer && typeof noteIndexer.enqueue === 'function') {
          for (const noteId of migratedNoteIds) {
            try {
              noteIndexer.enqueue({ id: noteId });
            } catch (error) {
              console.warn(`[PaperQuay] Failed to enqueue migrated note ${noteId} for re-indexing.`, error);
            }
          }
        }
        graphSnapshotCache?.invalidate?.();
        invalidateAttachmentAvailability();
        invalidateRagStatusCache?.();
        return result;
      } finally {
        db.exec('DETACH DATABASE linked');
      }
    });
  }
  return {
    listMissingCitedPapers: args => listMissingCitedPapers(store, args),
    findDuplicatePapers: args => findDuplicatePapers(store.getDatabase(), args),
    mergeDuplicatePapers,
  };
}

module.exports = { createLibraryMergeAndMissingRefs };
