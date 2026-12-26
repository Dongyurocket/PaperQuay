'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('./nodeSqlite.cjs');

function ensureComparisonMatrixSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS comparison_matrices (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, paper_ids TEXT NOT NULL, columns_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comparison_matrix_cells (
      id TEXT PRIMARY KEY, matrix_id TEXT NOT NULL, paper_id TEXT NOT NULL, column_id TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '', quote TEXT, page_index INTEGER, block_id TEXT,
      status TEXT NOT NULL DEFAULT 'idle', error TEXT, edited_by_user INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, UNIQUE(matrix_id, paper_id, column_id),
      FOREIGN KEY(matrix_id) REFERENCES comparison_matrices(id) ON DELETE CASCADE
    );
  `);
}

const { appendNoteAnchorBlocks } = require('../../src/shared/noteAnchorBlocks.cjs');
const { parseMarkdownToTiptap } = require('../../src/shared/markdownToTiptap.cjs');

function matrixRow(row) {
  if (!row) throw new Error('Matrix does not exist');
  return {
    id: row.id, title: row.title, paperIds: JSON.parse(row.paper_ids),
    columns: JSON.parse(row.columns_json), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function cellRow(row) {
  if (!row) throw new Error('Unknown matrix cell');
  return {
    id: row.id, matrixId: row.matrix_id, paperId: row.paper_id, columnId: row.column_id,
    value: row.value, quote: row.quote, pageIndex: row.page_index, blockId: row.block_id,
    status: row.status, error: row.error, editedByUser: Boolean(row.edited_by_user), updatedAt: row.updated_at,
  };
}

function csvEscape(text) {
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function latexEscape(text) {
  const escapes = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
  return text.replace(/[\\%&#_${}~^]/g, char => escapes[char] ?? '\\' + char).replace(/[\r\n]+/g, ' ');
}

function markdownEscape(text) {
  return text.replace(/([\\|])/g, '\\$1').replace(/</g, '&lt;').replace(/\r\n?|\n/g, '<br>');
}

function formatRows(rows, format) {
  if (format === 'csv') return rows.map(row => row.map(csvEscape).join(',')).join('\r\n');
  if (format === 'latex-booktabs') {
    const [head, ...body] = rows.map(row => row.map(latexEscape).join(' & ') + ' \\\\');
    return ['\\begin{table}', '\\centering', '\\begin{tabular}{' + 'l'.repeat(rows[0].length) + '}',
      '\\toprule', head, '\\midrule', ...body, '\\bottomrule', '\\end{tabular}', '\\end{table}'].join('\n');
  }
  const [head, ...body] = rows.map(row => '| ' + row.map(markdownEscape).join(' | ') + ' |');
  return [head, '| ' + rows[0].map(() => '---').join(' | ') + ' |', ...body].join('\n');
}

async function localEvidence(context, cache, paperId, column) {
  const paper = context.store.getPaper(paperId);
  if (!paper) throw new Error('Paper no longer available');
  const queryText = [column.label, column.prompt].filter(Boolean).join(' ').slice(0, 2000);
  const hits = paper.ragEnabled ? await context.ragStore.retrieveKeywordChunks({
    documentKeys: [paperId, 'native-library:' + paperId], queryText, topK: 6,
  }) : [];
  const hit = hits.find(row => row.text && row.blockId && row.pageIndex != null);
  if (hit) return { value: hit.text, quote: hit.text, pageIndex: hit.pageIndex, blockId: hit.blockId };

  if (!cache.has(paperId)) cache.set(paperId, require('./mineruReferenceExtractor.cjs').readMineru(context, paperId));
  const { blocks, markdown } = await cache.get(paperId);
  const terms = new Set(queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const candidates = [...hits];
  for (const [index, block] of blocks.entries()) {
    const next = blocks[index + 1];
    if (block.type === 'title' && next && next.type !== 'title') {
      candidates.push({ ...next, heading: block.text });
    } else {
      candidates.push(block);
    }
  }
  if (!blocks.length) {
    for (const text of markdown.split(/\r?\n/)) if (text.trim()) candidates.push({ text });
  }
  let best;
  let max = 0;
  for (const candidate of candidates) {
    const text = [candidate.heading, candidate.text].join(' ').toLowerCase();
    let score = 0;
    for (const term of terms) if (text.includes(term)) score++;
    if (score > max || (score === max && score && candidate.blockId && !best?.blockId)) {
      best = candidate;
      max = score;
    }
  }
  best ??= hits[0];
  if (!best?.text) throw new Error('No matching local evidence');
  const quote = best.text.slice(0, 1200);
  return { value: quote, quote, pageIndex: best.pageIndex ?? null, blockId: best.blockId ?? null };
}

function createComparisonMatrixStore(context) {
  const { store, noteStore, ragStore } = context;
  const runs = new Map();
  let closing = false;
  const database = () => store.getDatabase();
  database().exec("UPDATE comparison_matrix_cells SET status='error',error='Extraction interrupted' WHERE status='running'");

  function get(id) {
    const matrix = matrixRow(database().prepare('SELECT * FROM comparison_matrices WHERE id=?').get(id));
    const cells = database().prepare('SELECT * FROM comparison_matrix_cells WHERE matrix_id=? ORDER BY rowid').all(id).map(cellRow);
    return { matrix, cells };
  }

  function create({ title, paperIds, columns }) {
    if (!paperIds.length || !columns.length || new Set(paperIds).size !== paperIds.length ||
        new Set(columns.map(c => c.id)).size !== columns.length || columns.some(c => !c.id.trim() || !c.label.trim())) {
      throw new Error('Matrix requires distinct paper and column IDs');
    }
    const id = 'matrix_' + crypto.randomUUID();
    const now = Date.now();
    const db = database();
    return withTransaction(db, () => {
      db.prepare(`INSERT INTO comparison_matrices(id,title,paper_ids,columns_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .run(id, title, JSON.stringify(paperIds), JSON.stringify(columns), now, now);
      const insert = db.prepare(`INSERT INTO comparison_matrix_cells(id,matrix_id,paper_id,column_id,updated_at)
        VALUES (?,?,?,?,?) ON CONFLICT(matrix_id,paper_id,column_id) DO NOTHING`);
      for (const paperId of paperIds) {
        if (!store.getPaper(paperId)) throw new Error(`Unknown paper: ${paperId}`);
        for (const column of columns) insert.run(crypto.randomUUID(), id, paperId, column.id, now);
      }
      return get(id).matrix;
    });
  }

  function readCell({ matrixId, paperId, columnId }) {
    return cellRow(database().prepare(`SELECT * FROM comparison_matrix_cells
      WHERE matrix_id=? AND paper_id=? AND column_id=?`).get(matrixId, paperId, columnId));
  }

  function save(cell) {
    const db = database();
    return withTransaction(db, () => {
      const now = Date.now();
      const result = db.prepare(`UPDATE comparison_matrix_cells SET value=?,quote=?,page_index=?,block_id=?,
        status=?,error=?,edited_by_user=?,updated_at=max(updated_at+1,?) WHERE id=? AND updated_at=?`)
        .run(cell.value, cell.quote, cell.pageIndex, cell.blockId, cell.status, cell.error,
          Number(cell.editedByUser), now, cell.id, cell.updatedAt);
      if (!result.changes) return null;
      db.prepare('UPDATE comparison_matrices SET updated_at=max(updated_at+1,?) WHERE id=?').run(now, cell.matrixId);
      return readCell(cell);
    });
  }

  function updateCell(input) {
    const cell = save({ ...readCell(input), ...input, status: 'done', error: null, editedByUser: input.editedByUser ?? true });
    if (!cell) throw new Error('Matrix cell changed');
    return cell;
  }

  function busy(id) {
    return [...runs.values()].some(run => run.matrixId === id);
  }

  async function extract({ matrixId, runId = crypto.randomUUID(), paperIds, columnIds, concurrency = 3 }) {
    if (closing) throw new Error('Matrix store is closing');
    if (!runId.trim() || runId !== runId.trim() || runId.length > 180) throw new Error('Invalid runId');
    if (runs.has(runId) || busy(matrixId)) throw new Error('Extraction already running');
    const { matrix, cells } = get(matrixId);
    const columns = new Map(matrix.columns.map(column => [column.id, column]));
    const tasks = cells.filter(cell => !cell.editedByUser && (!paperIds || paperIds.includes(cell.paperId))
      && (!columnIds || columnIds.includes(cell.columnId)));
    let finish = () => {};
    const done = new Promise(resolve => { finish = () => resolve(undefined); });
    const state = { canceled: false, matrixId, done };
    const cache = new Map();
    let cursor = 0;
    let completed = 0;
    let failed = 0;
    async function worker() {
      while (cursor < tasks.length && !state.canceled) {
        const previous = tasks[cursor++];
        const running = save({ ...previous, status: 'running', error: null });
        if (!running) continue;
        let next;
        try {
          await new Promise(resolve => setImmediate(resolve));
          if (!state.canceled) {
            const evidence = await localEvidence(context, cache, previous.paperId, columns.get(previous.columnId));
            next = { ...running, ...evidence, status: 'done' };
          }
        } catch (error) {
          next = { ...running, status: 'error', error: String(error.message ?? error) };
        }
        if (state.canceled) {
          save({ ...previous, updatedAt: running.updatedAt });
        } else if (save(next)) {
          if (next.status === 'done') completed++;
          else failed++;
        }
      }
    }
    runs.set(runId, state);
    try {
      await ragStore.createAgentRun({ runId, sessionId: matrixId, instruction: matrix.title, model: 'local-evidence' });
      let status = 'error';
      try {
        const workers = Array.from({ length: Math.min(6, Math.max(1, concurrency), tasks.length) }, worker);
        const results = await Promise.allSettled(workers);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
        status = state.canceled ? 'aborted' : failed ? 'error' : 'done';
      } finally {
        await ragStore.finishAgentRun({ runId, status, turns: completed + failed });
      }
      return { runId, completed, failed, canceled: state.canceled, cells: get(matrixId).cells };
    } finally {
      runs.delete(runId);
      finish();
    }
  }

  function exportMatrix({ matrixId, format, noteTitle }) {
    const { matrix, cells } = get(matrixId);
    const titles = new Map(matrix.paperIds.map(id => [id, store.getPaper(id)?.title || id]));
    const rows = [['Paper', ...matrix.columns.map(column => column.label)]];
    for (const id of matrix.paperIds) {
      const values = new Map(cells.filter(cell => cell.paperId === id).map(cell => [cell.columnId, cell.value]));
      rows.push([titles.get(id), ...matrix.columns.map(column => values.get(column.id) ?? '')]);
    }
    const content = formatRows(rows, format);
    if (format !== 'synthesis-note') return { format, content };
    const anchors = cells.filter(cell => cell.quote?.trim() && cell.pageIndex != null && cell.blockId?.trim())
      .map(cell => ({
        id: crypto.randomUUID(), paperId: cell.paperId, sourceTitle: titles.get(cell.paperId),
        source: 'blocks', excerpt: cell.quote, blockId: cell.blockId, pageIndex: cell.pageIndex,
        label: matrix.columns.find(column => column.id === cell.columnId).label,
      }));
    const note = noteStore.createNote({
      paperId: 'global-notes', type: 'standalone', title: noteTitle || matrix.title,
      content, contentJson: appendNoteAnchorBlocks(parseMarkdownToTiptap(content), anchors),
      anchors, linkedPaperIds: matrix.paperIds,
    });
    return { format, content, noteId: note.id };
  }

  return {
    list: () => database().prepare('SELECT * FROM comparison_matrices ORDER BY updated_at DESC').all().map(matrixRow),
    get, create, updateCell, extract, export: exportMatrix,
    close() {
      closing = true;
      for (const run of runs.values()) run.canceled = true;
      return runs.size ? Promise.all([...runs.values()].map(run => run.done)) : null;
    },
    delete({ id }) {
      if (busy(id)) throw new Error('Extraction in progress');
      return Boolean(database().prepare('DELETE FROM comparison_matrices WHERE id=?').run(id).changes);
    },
    cancel({ runId }) {
      const run = runs.get(runId);
      if (run) run.canceled = true;
      return { canceled: Boolean(run) };
    },
  };
}

module.exports = { createComparisonMatrixStore, ensureComparisonMatrixSchema };
