const crypto = require('node:crypto');
const { rrfFuse } = require('./ragStore.cjs');
const { paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const {
  buildFtsMatchQuery,
  extractShortCoreTerms,
  tokenizeMixedLanguageText,
} = require('../../src/shared/ragQueryUtils.cjs');

const PAGE_KINDS = ['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'];
const NOTE_CHUNK_MAX_TOKENS = 420;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const CJK_ONLY_TERM_RE = /^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/;

function estimateNoteTokens(text) {
  const wideCount = (String(text ?? '').match(CJK_CHAR_RE) ?? []).length;
  return Math.ceil(wideCount + (String(text ?? '').length - wideCount) / 3);
}

function escapeSqlLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termMatchesNoteField(fieldText, term) {
  const text = String(fieldText ?? '');
  if (!text || !term) return false;
  if (CJK_ONLY_TERM_RE.test(term)) {
    return text.includes(term);
  }
  if (term.length <= 2) {
    return new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(term)}(?=$|[^A-Za-z0-9_])`, 'i').test(text);
  }
  return text.toLowerCase().includes(term.toLowerCase());
}

function scoreNoteLikeRow(row, query, terms) {
  const title = String(row.title ?? '');
  const content = String(row.content_text ?? row.content ?? '');
  const excerpt = String(row.excerpt ?? '');
  const lowerQuery = query.toLowerCase();
  let score = 0;

  if (lowerQuery.length >= 3) {
    if (title.toLowerCase().includes(lowerQuery)) score += 8;
    if (content.toLowerCase().includes(lowerQuery)) score += 4;
    if (excerpt.toLowerCase().includes(lowerQuery)) score += 2;
  }

  for (const term of terms) {
    if (termMatchesNoteField(title, term)) score += 5;
    if (termMatchesNoteField(content, term)) score += 2;
    if (termMatchesNoteField(excerpt, term)) score += 1;
  }

  return score;
}

function buildPaperNotesPredicate(db, paperId, { tableAlias = '', paperIdOnly = false } = {}) {
  const col = (name) => tableAlias ? `${tableAlias}.${name}` : name;
  const candidates = paperIdCandidates(paperId);
  if (candidates.length === 0) {
    return { sql: '(0)', params: [] };
  }
  const placeholders = candidates.map(() => '?').join(', ');
  const clauses = [`${col('paper_id')} IN (${placeholders})`];
  const params = [...candidates];
  if (!paperIdOnly) {
    const columns = new Set(db.prepare('PRAGMA table_info(notes)').all().map((row) => row.name));
    if (columns.has('linked_paper_id')) {
      clauses.push(`${col('linked_paper_id')} IN (${placeholders})`);
      params.push(...candidates);
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_paper_links'").get()) {
      clauses.push(`${col('id')} IN (SELECT npl.note_id FROM note_paper_links npl WHERE npl.paper_id IN (${placeholders}))`);
      params.push(...candidates);
    }
  }
  return { sql: `(${clauses.join(' OR ')})`, params };
}

function checkNotesFtsHealth(db) {
  const liveCount = Number(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE deleted_at IS NULL').get().n);
  const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'").get());
  if (!exists) return { exists, stale: false, liveCount, ftsCount: 0, missingCount: 0 };
  const ftsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM notes_fts').get().n);
  const missingCount = ftsCount === liveCount ? Number(db.prepare('SELECT COUNT(*) AS n FROM notes n LEFT JOIN notes_fts f ON f.note_id = n.id WHERE n.deleted_at IS NULL AND f.note_id IS NULL').get().n) : 0;
  return { exists, stale: ftsCount !== liveCount || missingCount > 0, liveCount, ftsCount, missingCount };
}

function noteConditions(db, request, { tableAlias = '' } = {}) {
  const col = (name) => tableAlias ? `${tableAlias}.${name}` : name;
  const columns = new Set(db.prepare('PRAGMA table_info(notes)').all().map((row) => row.name));
  const conditions = [`${col('deleted_at')} IS NULL`];
  const params = [];
  if (Array.isArray(request.noteIds)) {
    const ids = request.noteIds.filter((id) => typeof id === 'string');
    if (ids.length === 0) {
      conditions.push('0');
    } else {
      conditions.push(`${col('id')} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(ids));
    }
  }
  if (request.paperId) {
    const predicate = buildPaperNotesPredicate(db, request.paperId, { tableAlias, paperIdOnly: request.paperIdOnly });
    conditions.push(predicate.sql);
    params.push(...predicate.params);
  }
  if (request.pageKind) {
    if (!PAGE_KINDS.includes(request.pageKind)) throw new Error(`Unsupported note page kind: ${request.pageKind}`);
    conditions.push(columns.has('page_kind') ? `${col('page_kind')} = ?` : '0');
    if (columns.has('page_kind')) params.push(request.pageKind);
  }
  if (request.linkedPaperId) {
    const linkedCandidates = paperIdCandidates(request.linkedPaperId);
    if (columns.has('linked_paper_id') && linkedCandidates.length > 0) {
      const placeholders = linkedCandidates.map(() => '?').join(', ');
      conditions.push(`${col('linked_paper_id')} IN (${placeholders})`);
      params.push(...linkedCandidates);
    } else {
      conditions.push('0');
    }
  }
  if (request.type) {
    if (!['highlight', 'area', 'standalone', 'ai-chat'].includes(request.type)) throw new Error(`Unsupported note type: ${request.type}`);
    conditions.push(`${col('type')} = ?`);
    params.push(request.type);
  }
  if (request.tag) {
    conditions.push(`${col('id')} IN (SELECT note_id FROM note_tags WHERE lower(tag) = lower(?))`);
    params.push(String(request.tag).replace(/^#/, ''));
  }
  return { conditions, params };
}

function eligibleNoteRows(db, request = {}) {
  const { conditions, params } = noteConditions(db, request);
  return db.prepare(`SELECT * FROM notes WHERE ${conditions.join(' AND ')}
    ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id ASC`).all(...params);
}

function keywordNotes(db, request = {}) {
  const rawQuery = String(request.query ?? '').trim();
  const query = rawQuery.toLowerCase();
  const limit = Math.max(1, Math.min(100, Number(request.limit) || 10));
  const { conditions, params } = noteConditions(db, request);
  const qualifiedConditions = noteConditions(db, request, { tableAlias: 'n' }).conditions;
  const defaultOrder = 'ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id ASC LIMIT ?';

  if (!query) {
    const rows = db.prepare(`SELECT * FROM notes WHERE ${conditions.join(' AND ')} ${defaultOrder}`).all(...params, limit);
    return { rows, channel: 'fts' };
  }

  const ftsExists = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'").get(),
  );
  const health = ftsExists ? checkNotesFtsHealth(db) : null;
  const warning = health?.stale ? `notes_fts 索引与有效笔记数不一致（索引 ${health.ftsCount} / 有效 ${health.liveCount}${health.missingCount > 0 ? `，缺失 ${health.missingCount}` : ''}），已启用 LIKE 补全；建议打开 PaperQuay 桌面端自动重建笔记全文索引。` : '';
  const healthInfo = warning ? { ftsHealth: health, warning } : {};
  const rawWhitespaceTokens = query.split(/\s+/).filter(Boolean);
  const shortTerms = extractShortCoreTerms(rawQuery);
  const contentTerms = tokenizeMixedLanguageText(rawQuery, { includeCjkBigrams: false });
  const ftsEligibleTerms = contentTerms.filter((token) => token.length >= 3);
  const orMatchQuery = buildFtsMatchQuery(rawQuery);

  const runFtsQuery = (matchExpression) => {
    if (!matchExpression) return [];
    try {
      // 词法通道按 bm25(notes_fts) 相关性排序（标题加权高于正文），替代纯按时间排序。
      return db.prepare(`
        SELECT n.*
        FROM notes_fts f
        JOIN notes n ON n.id = f.note_id
        WHERE f.notes_fts MATCH ?
          AND ${qualifiedConditions.join(' AND ')}
        ORDER BY bm25(notes_fts, 0.0, 4.0, 1.0, 1.5) ASC, n.is_pinned DESC, n.updated_at DESC, n.created_at DESC, n.id ASC
        LIMIT ?
      `).all(matchExpression, ...params, limit);
    } catch {
      try {
        return db.prepare(`
          SELECT n.*
          FROM notes_fts f
          JOIN notes n ON n.id = f.note_id
          WHERE f.notes_fts MATCH ?
            AND ${qualifiedConditions.join(' AND ')}
          ORDER BY bm25(notes_fts) ASC, n.is_pinned DESC, n.updated_at DESC, n.created_at DESC, n.id ASC
          LIMIT ?
        `).all(matchExpression, ...params, limit);
      } catch {
        /* Old or unavailable FTS indexes retain the LIKE contract. */
        return [];
      }
    }
  };

  let ftsRows = [];
  const strictWhitespaceAnd =
    rawWhitespaceTokens.length >= 2 &&
    rawWhitespaceTokens.every((token) => token.length >= 3);

  if (ftsExists) {
    if (strictWhitespaceAnd) {
      // 保留空格多词查询的 AND 精度（如 "alpha beta" 只匹配同时包含两词的笔记），并按 BM25 排序。
      const andMatch = rawWhitespaceTokens
        .map((token) => `"${token.replaceAll('"', '""')}"`)
        .join(' AND ');
      ftsRows = runFtsQuery(andMatch);
    } else if (orMatchQuery && ftsEligibleTerms.length > 0) {
      // 混合中英文或长句查询走 ragQueryUtils 切词与 4-6 字中文重叠切分 + BM25 排序。
      const exactPhraseMatch =
        rawWhitespaceTokens.length === 1 && rawQuery.length >= 3 && rawQuery.length <= 6
          ? `"${rawQuery.replaceAll('"', '""')}"`
          : '';
      if (exactPhraseMatch) {
        ftsRows = runFtsQuery(exactPhraseMatch);
      }
      if (ftsRows.length === 0 && rawQuery.length > 4) {
        ftsRows = runFtsQuery(orMatchQuery);
      }
    }
  }

  // 当存在 <3 字符核心词（如双字中文“模型/误差”、双字英文缩写 RL/KL）或 FTS 0 行时，
  // 通过有界 LIKE 通道补全并按标题/正文命中相关性排序。
  let likeRows = [];
  if (ftsRows.length === 0 || shortTerms.length > 0 || health?.stale) {
    const likeTerms = [];
    const seenLike = new Set();
    const pushLike = (term) => {
      const cleaned = String(term ?? '').trim().toLowerCase();
      if (!cleaned || seenLike.has(cleaned)) return;
      seenLike.add(cleaned);
      likeTerms.push(cleaned);
    };
    if (strictWhitespaceAnd) {
      for (const term of rawWhitespaceTokens) pushLike(term);
    } else if (query.length >= 2) pushLike(query);
    for (const term of shortTerms.slice(0, 6)) pushLike(term);

    if (likeTerms.length > 0) {
      const likeClauses = [];
      const likeParams = [];
      for (const term of likeTerms) {
        const pattern = `%${escapeSqlLike(term)}%`;
        likeClauses.push(
          "(lower(title) LIKE ? ESCAPE '\\' OR lower(content) LIKE ? ESCAPE '\\' OR lower(COALESCE(content_text, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(excerpt, '')) LIKE ? ESCAPE '\\')",
        );
        likeParams.push(pattern, pattern, pattern, pattern);
      }
      const candidateLimit = Math.min(200, Math.max(limit * 4, 40));
      const rawCandidates = db.prepare(`
        SELECT * FROM notes
        WHERE ${conditions.join(' AND ')}
          AND (${likeClauses.join(strictWhitespaceAnd ? ' AND ' : ' OR ')})
        ORDER BY is_pinned DESC, updated_at DESC, created_at DESC, id ASC
        LIMIT ?
      `).all(...params, ...likeParams, candidateLimit);

      const scoreTerms = strictWhitespaceAnd ? rawWhitespaceTokens : shortTerms.length > 0 ? shortTerms : [rawQuery];
      likeRows = rawCandidates
        .map((row) => ({
          row,
          likeScore: scoreNoteLikeRow(row, rawQuery, scoreTerms),
        }))
        .filter((entry) => entry.likeScore > 0)
        .sort((left, right) => (
          right.likeScore - left.likeScore ||
          (Number(right.row.is_pinned) || 0) - (Number(left.row.is_pinned) || 0) ||
          (Number(right.row.updated_at) || 0) - (Number(left.row.updated_at) || 0) ||
          String(left.row.id).localeCompare(String(right.row.id))
        ))
        .map((entry) => entry.row);
    }
  }

  if (ftsRows.length > 0) {
    if (likeRows.length === 0) {
      return { rows: ftsRows.slice(0, limit), channel: 'fts', ...healthInfo };
    }
    const merged = new Map();
    for (const row of ftsRows) merged.set(row.id, row);
    for (const row of likeRows) {
      if (!merged.has(row.id)) merged.set(row.id, row);
    }
    return { rows: [...merged.values()].slice(0, limit), channel: 'fts', ...healthInfo };
  }

  return { rows: likeRows.slice(0, limit), channel: 'like', ...healthInfo };
}

function noteProse(note) {
  const blocks = [];
  let snapshotLevel = null;
  const visit = (node) => {
    if (!node || ['noteAnchorBlock', 'noteAnchorLink', 'paperReference'].includes(node.type)) return '';
    if (node.type === 'text') return node.text || '';
    if (node.type === 'wikiLink') {
      return String(node.attrs?.label || node.attrs?.noteTitle || node.attrs?.title || node.attrs?.id || '').trim();
    }
    if (node.type === 'hashTag') {
      const tag = String(node.attrs?.tag || node.attrs?.label || '').trim().replace(/^#+/, '');
      return tag ? `#${tag}` : '';
    }
    if (node.type === 'inlineMath' || node.type === 'blockMath') {
      return String(node.attrs?.latex ?? '').trim();
    }
    if (node.type === 'hardBreak') return '\n';
    const blockContainer = ['doc', 'bulletList', 'orderedList', 'listItem', 'taskList', 'taskItem', 'blockquote', 'table', 'tableRow', 'tableCell', 'tableHeader'].includes(node.type);
    return (node.content || []).map(visit).join(blockContainer ? '\n\n' : '');
  };
  if (note.contentJson?.content) {
    for (const node of note.contentJson.content) {
      const text = visit(node).trim();
      if (node.type === 'heading') {
        const level = Number(node.attrs?.level) || 2;
        if (/^(原文快照|source snapshot|original snapshot)$/i.test(text)) {
          snapshotLevel = level;
          continue;
        }
        if (snapshotLevel !== null && level <= snapshotLevel) snapshotLevel = null;
      }
      if (snapshotLevel === null && text) {
        blocks.push(node.type === 'heading' ? `${'#'.repeat(Number(node.attrs?.level) || 2)} ${text}` : text);
      }
    }
    return blocks.join('\n\n');
  }
  // Markdown imports without structured JSON: omit evidence sections and anchor links.
  const lines = String(note.contentText ?? note.content ?? '').split(/\r?\n/);
  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      if (/^(原文快照|source snapshot|original snapshot)$/i.test(heading[2].trim())) {
        snapshotLevel = heading[1].length;
        continue;
      }
      if (snapshotLevel !== null && heading[1].length <= snapshotLevel) snapshotLevel = null;
    }
    if (snapshotLevel === null) blocks.push(line.replace(/\[[^\]]*\]\(paperquay:\/\/anchor[^)]*\)/g, ''));
  }
  return blocks.join('\n').trim();
}

function computeNoteHardEnd(text, start, maxChars, maxTokens = NOTE_CHUNK_MAX_TOKENS) {
  const charEnd = Math.min(text.length, start + maxChars);
  if (estimateNoteTokens(text.slice(start, charEnd)) <= maxTokens) {
    return charEnd;
  }
  let low = start + 1;
  let high = charEnd;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateNoteTokens(text.slice(start, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(start + 1, low);
}

// Reader RAG's paragraph/punctuation/whitespace soft breaks and overlap,
// with fixed Chinese punctuation breaks ([。！？；] without requiring \s+)
// and token-aware chunk ceiling for 512-token Chinese embedding models.
function splitLongSection(text, maxChars) {
  const parts = [];
  let start = 0;
  const breakPatterns = [
    /\n{2,}/g,
    /(?:[。！？][”’」』）)]*|[.!?](?:\s+|$))/g,
    /(?:[；][”’」』）)]*|;(?:\s+|$))/g,
    /\n/g,
    /\s+/g,
  ];
  while (start < text.length) {
    const hardEnd = computeNoteHardEnd(text, start, maxChars);
    let end = hardEnd;
    if (end < text.length) {
      const window = text.slice(start, end);
      const minLen = Math.floor((end - start) * 0.52);
      for (const pattern of breakPatterns) {
        let bestEnd = null;
        for (const match of window.matchAll(pattern)) {
          if (match.index === undefined) continue;
          const candidateLen = match.index + match[0].length;
          if (candidateLen >= minLen) {
            bestEnd = start + candidateLen;
          }
        }
        if (bestEnd !== null) {
          end = bestEnd;
          break;
        }
      }
    }
    const piece = text.slice(start, end).trim();
    if (piece) parts.push(piece);
    if (end >= text.length) break;
    const overlap = Math.min(120, Math.max(24, Math.floor((end - start) * 0.2)));
    const rawOverlapStart = Math.max(start + 1, end - overlap);
    let nextStart = rawOverlapStart;
    for (const match of text.slice(rawOverlapStart, end).matchAll(/[.!?。！？；\n]\s*/g)) {
      const candidate = rawOverlapStart + match.index + match[0].length;
      if (candidate > start && end - candidate >= 24) nextStart = candidate;
    }
    if (nextStart === rawOverlapStart) {
      if (/\s/.test(text[nextStart])) {
        while (nextStart < end && /\s/.test(text[nextStart])) nextStart++;
      } else if (/[A-Za-z0-9_]/.test(text[nextStart - 1]) && /[A-Za-z0-9_]/.test(text[nextStart])) {
        while (nextStart < end && /[A-Za-z0-9_]/.test(text[nextStart])) nextStart++;
        while (nextStart < end && /\s/.test(text[nextStart])) nextStart++;
      }
    }
    start = Math.max(start + 1, nextStart);
  }
  return parts;
}

function chunkNote(note, maxChars = 900) {
  const prose = noteProse(note);
  const title = String(note.title || '').trim();
  if (!prose && !title) return [];
  const sections = prose.length <= maxChars ? [prose] : prose.split(/(?=^#{1,6}\s)/m).filter(Boolean);
  const parts = sections.flatMap((section) => {
    const heading = section.match(/^#{1,6}\s+[^\n]+/m)?.[0];
    return splitLongSection(section, maxChars).map((piece, index) =>
      index > 0 && heading ? `${heading}\n\n${piece}` : piece);
  });
  if (!parts.length) parts.push('');
  return parts.map((text, index) => ({
    chunkId: `note:${note.id}:${index}`, chunkIndex: index,
    text: [title, text].filter(Boolean).join('\n\n'), pageIndex: null, blockId: null,
  }));
}

function noteSignature(note) {
  return crypto.createHash('sha256').update(JSON.stringify(chunkNote(note).map((chunk) => chunk.text))).digest('hex');
}

function fuseNotes(vectorRows, keywordRows, channel, limit) {
  const wrap = (rows) => rows.map((row) => ({ ...row, chunkId: row.id, sourceType: 'note' }));
  const vectors = new Set(vectorRows.map((row) => row.id));
  const keywords = new Set(keywordRows.map((row) => row.id));
  return rrfFuse(wrap(vectorRows), wrap(keywordRows)).slice(0, limit).map((row) => ({
    ...row,
    channels: [...(vectors.has(row.id) ? ['vector'] : []), ...(keywords.has(row.id) ? [channel] : [])],
  }));
}

module.exports = { buildPaperNotesPredicate, checkNotesFtsHealth, keywordNotes, eligibleNoteRows, chunkNote, noteSignature, noteProse, fuseNotes };
