'use strict';

const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');
const crypto = require('node:crypto');
const { withTransaction } = require('./nodeSqlite.cjs');

function ensurePdfBookmarkSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pdf_bookmarks (
      id TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL,
      page_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      color TEXT,
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_pdf_bookmarks_paper_page
      ON pdf_bookmarks(paper_id, page_number, updated_at DESC);
  `);
}

function bookmarkRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    paperId: row.paper_id,
    pageNumber: Number(row.page_number),
    title: row.title,
    ...(row.color == null ? {} : { color: row.color }),
    ...(row.note == null ? {} : { note: row.note }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function createPdfBookmarkStore({ store }) {
  return {
    list({ paperId }) {
      return store.getDatabase().prepare(`SELECT * FROM pdf_bookmarks WHERE paper_id = ? ORDER BY page_number, updated_at, id`)
        .all(canonicalPaperId(paperId)).map(bookmarkRow);
    },
    upsert(input) {
      const paperId = canonicalPaperId(input.paperId);
      const now = Date.now();
      const id = String(input.id || `bookmark_${crypto.randomUUID()}`);
      const db = store.getDatabase();
      return withTransaction(db, () => {
        const prior = db.prepare('SELECT * FROM pdf_bookmarks WHERE id=?').get(id);
        if (prior && prior.paper_id !== paperId) throw new Error('Bookmark belongs to another paper');
        db.prepare(`
          INSERT INTO pdf_bookmarks (id, paper_id, page_number, title, color, note, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            paper_id = excluded.paper_id,
            page_number = excluded.page_number,
            title = excluded.title,
            color = excluded.color,
            note = excluded.note,
            updated_at = max(pdf_bookmarks.updated_at+1, excluded.updated_at)
        `).run(id, paperId, Math.trunc(input.pageNumber), input.title,
          input.color === undefined ? prior?.color ?? null : input.color,
          input.note === undefined ? prior?.note ?? null : input.note, now, now);
        return bookmarkRow(db.prepare('SELECT * FROM pdf_bookmarks WHERE id=?').get(id));
      });
    },
    delete({ id }) {
      return Boolean(store.getDatabase().prepare('DELETE FROM pdf_bookmarks WHERE id = ?').run(String(id)).changes);
    },
  };
}

module.exports = { createPdfBookmarkStore, ensurePdfBookmarkSchema };
