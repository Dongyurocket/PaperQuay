import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createDistillPreviewState,
  markDistillPreviewProcessing,
  markDistillPreviewReady,
} from '../src/features/notes/noteDistillPreview.ts';
import type { SelectedExcerpt } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteVault, decodeFrontmatter } = require('../electron/backend/noteVault.cjs');

const formula = '$$\nE = mc^2 + \\frac{a}{b}\n$$';

function largeExcerpt() {
  const source = `${'A'.repeat(14_000)}\n\n${formula}\n\n${'B'.repeat(14_000)}`;
  const excerpt = source.padEnd(30_000, 'Z').slice(0, 30_000);
  assert.equal(excerpt.length, 30_000);
  assert.ok(excerpt.includes(formula));
  return excerpt;
}

function blockIds() {
  return Array.from({ length: 25 }, (_, index) => `block-${index + 1}`);
}

function makeStore(label: string) {
  const dataDir = mkdtempSync(path.join(tmpdir(), `paperquay-${label}-`));
  const store = createNoteStore({
    dataDir,
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
  });
  return { dataDir, store };
}

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: unknown) {
    console.warn(`cleanup skipped for ${dir}: ${String(error)}`);
  }
}

function makeAnchors() {
  const ids = blockIds();
  const excerpt = largeExcerpt();
  return {
    excerpt,
    ids,
    anchors: [
      {
        id: 'anchor-main',
        paperId: 'paper-1',
        label: 'Pages 3–6',
        excerpt,
        source: 'blocks',
        blockId: ids[0],
        blockIds: [...ids, ids[0], '', '   '],
        pageIndex: 2,
        pageEndIndex: 5,
        createdAt: 1,
      },
      {
        id: 'anchor-null-end',
        paperId: 'paper-1',
        label: 'Null end',
        excerpt: 'short excerpt',
        source: 'pdf',
        pageIndex: 0,
        pageEndIndex: null,
        createdAt: 2,
      },
      {
        id: 'anchor-invalid-end',
        paperId: 'paper-1',
        label: 'Invalid end',
        excerpt: 'invalid end excerpt',
        source: 'pdf',
        pageIndex: 0,
        pageEndIndex: -1,
        createdAt: 3,
      },
    ],
  };
}

test('noteStore preserves long anchors across create, get, update, and list', () => {
  const { dataDir, store } = makeStore('note-anchor-store-test');
  const { excerpt, ids, anchors } = makeAnchors();

  try {
    const created = store.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Anchor Persistence',
      content: 'Body',
      anchors,
    });

    const read = store.getNote({ id: created.id });
    assert.equal(read.anchors[0].excerpt, excerpt);
    assert.deepEqual(read.anchors[0].blockIds, ids);
    assert.equal(read.anchors[0].pageEndIndex, 5);
    assert.equal(read.anchors[1].pageEndIndex, null);
    assert.equal(read.anchors[2].pageEndIndex, undefined);
    assert.equal(Object.hasOwn(read.anchors[2], 'pageEndIndex'), false);

    const updated = store.updateNote({
      id: created.id,
      patch: { title: 'Anchor Persistence Updated', anchors },
    });
    assert.equal(updated.anchors[0].excerpt, excerpt);
    assert.deepEqual(updated.anchors[0].blockIds, ids);
    assert.equal(updated.anchors[0].pageEndIndex, 5);

    const listed = store.listNotes({ search: 'Anchor Persistence Updated' })
      .find((note: { id: string }) => note.id === created.id);
    assert.ok(listed);
    assert.equal(listed.anchors[0].excerpt, excerpt);
    assert.deepEqual(listed.anchors[0].blockIds, ids);
    assert.equal(listed.anchors[0].pageEndIndex, 5);
  } finally {
    store.close();
    cleanupDir(dataDir);
  }
});

test('noteVault export/import frontmatter round-trips long anchors without truncation', async () => {
  const { dataDir, store } = makeStore('note-anchor-vault-test');
  const { excerpt, ids, anchors } = makeAnchors();
  const vaultDir = path.join(dataDir, 'vault');
  const library = { settings: { notesVaultDir: vaultDir }, papers: [] as unknown[] };
  const vault = createNoteVault({
    noteStore: store,
    store: {
      load: () => library,
      save: async () => undefined,
    },
  } as never);

  try {
    const note = store.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Anchor Persistence',
      content: 'Body',
      anchors,
    });

    const stats = await vault.syncNow();
    assert.equal(stats.exported, 1);
    const filePath = path.join(vaultDir, 'Anchor Persistence.md');
    const exported = readFileSync(filePath, 'utf8');
    const { fields } = decodeFrontmatter(exported);
    const restored = fields.anchors[0];

    assert.equal(restored.excerpt, excerpt);
    assert.ok(restored.excerpt.includes(formula));
    assert.deepEqual(restored.blockIds, ids);
    assert.equal(restored.pageEndIndex, 5);
    assert.equal(fields.anchors[1].pageEndIndex, null);

    // Force the vault side to import, then verify the DB-side provenance survives the cycle.
    writeFileSync(filePath, exported.replace('Body', 'Edited body'));
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);
    const imported = await vault.syncNow();
    assert.equal(imported.updated, 1);
    const reloaded = store.getNote({ id: note.id });
    assert.equal(reloaded.anchors[0].excerpt, excerpt);
    assert.deepEqual(reloaded.anchors[0].blockIds, ids);
    assert.equal(reloaded.anchors[0].pageEndIndex, 5);
  } finally {
    store.close();
    cleanupDir(dataDir);
  }
});

test('noteDistillPreview tracks chunk metadata through processing and ready transitions', () => {
  const selectedExcerpt: SelectedExcerpt = {
    text: 'Source excerpt',
    source: 'blocks',
    createdAt: 1,
  };
  const initial = createDistillPreviewState({ selectedExcerpt });
  assert.equal(initial.distillMeta, null);

  const meta = {
    chunked: true,
    chunkCount: 3,
    inputChars: 12_000,
    estimatedInputTokens: 3_600,
  };
  const ready = markDistillPreviewReady(initial, {
    title: 'Ready',
    text: 'Distilled',
    meta,
  });
  assert.deepEqual(ready.distillMeta, meta);

  const processing = markDistillPreviewProcessing(ready);
  assert.equal(processing.distillMeta, null);
  assert.equal(processing.phase, 'processing');

  const readyAgain = markDistillPreviewReady(processing, { title: 'Ready', text: 'Distilled' });
  assert.equal(readyAgain.distillMeta, null);
  assert.equal(readyAgain.phase, 'ready');
});
