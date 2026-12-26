import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteCommands } = require('../electron/backend/noteCommands.cjs');
const { createNoteVault, decodeFrontmatter, serializeNoteMarkdown } = require('../electron/backend/noteVault.cjs');
const { noteProse, chunkNote } = require('../electron/backend/noteSearch.cjs');
const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function createFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-b4-notes-'));
  const vaultDir = path.join(dir, 'vault');
  const appPaths = {
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  };
  const noteStore = createNoteStore(appPaths);
  const library = { settings: { notesVaultDir: vaultDir }, papers: [] as any[] };
  const store = {
    load: () => library,
    save: async () => undefined,
    saveSettings: async () => undefined,
    getPaper: (id: string) => library.papers.find((paper) => paper.id === id) ?? null,
  };
  const noteVault = createNoteVault({ noteStore, store } as any);
  const commands = createNoteCommands({ noteStore, noteVault, store, appPaths } as any);
  return { dir, vaultDir, appPaths, noteStore, noteVault, commands, library };
}

test('NOTE-02: soft-deleted targets are filtered from links/backlinks, blocked from update/deleteFolder, and trash lifecycle restores/purges cleanly', () => {
  const f = createFixture();
  try {
    const folder = f.noteStore.createFolder({ name: 'Working' });
    const target = f.noteStore.createNote({
      id: 'note-target',
      title: 'Target Concept',
      content: 'Target details about rotor wake',
      folderId: folder.id,
    });
    const source = f.noteStore.createNote({
      id: 'note-source',
      title: 'Source Note',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              { type: 'wikiLink', attrs: { noteId: target.id, label: target.title } },
              { type: 'text', text: ' and ' },
              { type: 'paperReference', attrs: { paperId: 'paper-42', label: 'Paper 42' } },
            ],
          },
        ],
      },
      folderId: folder.id,
    });

    assert.deepEqual(f.noteStore.getNote({ id: source.id }).linkedNoteIds, [target.id]);
    assert.equal(f.noteStore.listBacklinks({ noteId: target.id }).length, 1);

    // Soft-delete target: links and backlinks must exclude it immediately.
    f.noteStore.deleteNote({ id: target.id });
    assert.deepEqual(f.noteStore.getNote({ id: source.id }).linkedNoteIds, []);
    assert.deepEqual(f.noteStore.listBacklinks({ noteId: target.id }), []);

    // updateNote must reject touching a soft-deleted note even without expectedUpdatedAt.
    assert.throws(
      () => f.noteStore.updateNote({ id: target.id, patch: { title: 'Zombie Edit' } }),
      (error: any) => error?.code === 'NOTE_DELETED',
    );
    assert.throws(
      () => f.noteStore.updateNote({ id: target.id, patch: { title: 'Zombie Edit' }, expectedUpdatedAt: target.updatedAt }),
      (error: any) => error?.code === 'NOTE_CONFLICT',
    );

    // deleteFolder must NOT touch soft-deleted notes.
    const trashedBeforeDeleteFolder = f.commands.notes_list_trash({});
    assert.equal(trashedBeforeDeleteFolder.length, 1);
    assert.equal(trashedBeforeDeleteFolder[0].folderId, folder.id);
    const deletedFolderRes = f.noteStore.deleteFolder({ id: folder.id });
    assert.deepEqual(deletedFolderRes.affectedNoteIds, [source.id]);
    const trashedAfterDeleteFolder = f.commands.notes_list_trash({});
    assert.equal(trashedAfterDeleteFolder[0].folderId, folder.id);
    assert.equal(trashedAfterDeleteFolder[0].updatedAt, trashedBeforeDeleteFolder[0].updatedAt);

    // Restore via IPC command: clears deleted folderId, re-syncs FTS5 + links.
    const restored = f.commands.notes_restore({ id: target.id });
    assert.equal(restored.deletedAt, null);
    assert.equal(restored.folderId, null, 'restoreNote clears dangling deleted folderId');
    assert.deepEqual(f.noteStore.getNote({ id: source.id }).linkedNoteIds, [target.id]);
    assert.equal(f.noteStore.searchNotes({ query: 'rotor wake' }).rows.some((r: any) => r.id === target.id), true);

    // Purging a live note is rejected; soft-deleting then purging deletes note + revisions + FTS + links.
    assert.throws(
      () => f.commands.notes_purge({ id: source.id }),
      (error: any) => error?.code === 'NOTE_NOT_DELETED',
    );
    f.noteStore.saveRevision({ noteId: source.id, reason: 'manual' });
    f.noteStore.deleteNote({ id: source.id });
    assert.deepEqual(f.commands.notes_purge({ id: source.id }), { purged: true });
    assert.equal(f.noteStore.getNote({ id: source.id, includeDeleted: true }), null);
    assert.deepEqual(f.commands.notes_list_revisions({ noteId: source.id }), []);
    assert.deepEqual(f.commands.notes_purge({ id: source.id }), { purged: false });

    // emptyTrash supports olderThanDays retention policy and full empty.
    const oldDeleted = f.noteStore.createNote({ id: 'note-old-trash', title: 'Old Trash', content: 'old' });
    const recentDeleted = f.noteStore.createNote({ id: 'note-recent-trash', title: 'Recent Trash', content: 'recent' });
    f.noteStore.deleteNote({ id: oldDeleted.id });
    f.noteStore.deleteNote({ id: recentDeleted.id });

    const rawDb = new DatabaseSync(f.appPaths.notesDatabasePath);
    try {
      const fortyDaysAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
      rawDb.prepare('UPDATE notes SET deleted_at = ? WHERE id = ?').run(fortyDaysAgo, oldDeleted.id);
    } finally {
      rawDb.close();
    }

    const partialEmpty = f.commands.notes_empty_trash({ olderThanDays: 30 });
    assert.equal(partialEmpty.purgedCount, 1);
    assert.equal(f.noteStore.getNote({ id: oldDeleted.id, includeDeleted: true }), null);
    assert.ok(f.noteStore.getNote({ id: recentDeleted.id, includeDeleted: true }));

    const fullEmpty = f.commands.notes_empty_trash({});
    assert.equal(fullEmpty.purgedCount, 1);
    assert.deepEqual(f.commands.notes_list_trash({}), []);
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('FEAT-02: note_revisions retains latest 20 snapshots and restoreRevision preserves canonical ADR-0002 anchors', () => {
  const f = createFixture();
  try {
    const anchor = {
      id: 'anc-immutable-1',
      paperId: 'paper-1',
      label: 'P7',
      sourceTitle: 'Hover Performance',
      excerpt: 'Canonical immutable hover quote.',
      source: 'blocks',
      pageIndex: 6,
      createdAt: 1,
    };
    const note = f.noteStore.createNote({
      id: 'note-rev-1',
      title: 'Version 0',
      anchors: [anchor],
      contentJson: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Initial prose v0' }] },
          {
            type: 'noteAnchorBlock',
            attrs: {
              anchorId: anchor.id,
              label: anchor.label,
              sourceTitle: anchor.sourceTitle,
              excerpt: anchor.excerpt,
            },
          },
        ],
      },
    });

    // Trigger 24 explicit snapshots to verify bounded cap at 20.
    for (let i = 1; i <= 24; i += 1) {
      f.noteStore.updateNote({
        id: note.id,
        revisionReason: 'checkpoint',
        patch: {
          title: `Version ${i}`,
          contentJson: {
            type: 'doc',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: `Body version ${i}` }] },
              ...(i === 10
                ? [] // Simulate a revision snapshot that did not contain the anchor block.
                : [{
                    type: 'noteAnchorBlock',
                    attrs: {
                      anchorId: anchor.id,
                      label: anchor.label,
                      sourceTitle: anchor.sourceTitle,
                      excerpt: i === 12 ? 'TAMPERED SNAPSHOT EXCERPT' : anchor.excerpt,
                    },
                  }]),
            ],
          },
        },
      });
    }

    const revisions = f.commands.notes_list_revisions({ noteId: note.id, limit: 50 });
    assert.equal(revisions.length, 20, 'note_revisions must prune to latest 20 snapshots per note');
    assert.equal(revisions[0].title, 'Version 23');
    assert.equal(revisions[revisions.length - 1].title, 'Version 4');

    // Restore revision that had a tampered anchor excerpt: canonical anchor excerpt must win!
    const revTampered = revisions.find((r: any) => r.title === 'Version 12');
    assert.ok(revTampered);
    const current = f.noteStore.getNote({ id: note.id });
    assert.throws(
      () => f.commands.notes_restore_revision({
        noteId: note.id,
        revisionId: revTampered.id,
        expectedUpdatedAt: current.updatedAt - 1,
      }),
      (error: any) => error?.code === 'NOTE_CONFLICT',
    );

    const restoredTampered = f.commands.notes_restore_revision({
      noteId: note.id,
      revisionId: revTampered.id,
      expectedUpdatedAt: current.updatedAt,
    });
    assert.equal(restoredTampered.title, 'Version 12');
    assert.equal(restoredTampered.anchors[0].excerpt, 'Canonical immutable hover quote.');
    const anchorNode1 = restoredTampered.contentJson.content.find((n: any) => n.type === 'noteAnchorBlock');
    assert.equal(anchorNode1?.attrs?.excerpt, 'Canonical immutable hover quote.');

    // Restore revision that was missing the anchor block: canonical anchor block must be re-attached!
    const revMissingAnchor = revisions.find((r: any) => r.title === 'Version 10');
    assert.ok(revMissingAnchor);
    const restoredMissing = f.commands.notes_restore_revision({
      noteId: note.id,
      revisionId: revMissingAnchor.id,
      expectedUpdatedAt: restoredTampered.updatedAt,
    });
    assert.equal(restoredMissing.title, 'Version 10');
    const anchorNode2 = restoredMissing.contentJson.content.find((n: any) => n.type === 'noteAnchorBlock');
    assert.ok(anchorNode2, 'restoreRevision must preserve missing canonical anchors');
    assert.equal(anchorNode2.attrs.anchorId, anchor.id);
    assert.equal(anchorNode2.attrs.excerpt, 'Canonical immutable hover quote.');

    const afterRestores = f.commands.notes_list_revisions({ noteId: note.id });
    assert.equal(afterRestores[0].reason, 'pre_restore');
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('NOTE-03: Vault sync preserves long canonical title, ignores mtimeMs drift, syncs multiline YAML tags/pageKind/folder moves, and handles CRLF cleanly', async () => {
  const f = createFixture();
  try {
    // 1. Multiline YAML tags & single-quoted values parser.
    const parsedFm = decodeFrontmatter([
      '---',
      "title: 'O''Brien: Rotor Aerodynamics & Control'",
      'tags:',
      '  - aero',
      "  - 'rotor-wake'",
      '- hover',
      'pageKind: concept',
      '---',
      '',
      'Body line 1',
    ].join('\r\n'));
    assert.equal(parsedFm.fields.title, "O'Brien: Rotor Aerodynamics & Control");
    assert.deepEqual(parsedFm.fields.tags, ['aero', 'rotor-wake', 'hover']);
    assert.equal(parsedFm.fields.pageKind, 'concept');
    assert.equal(parsedFm.body, '\nBody line 1');

    // 2. Long title (>80 chars) with unsafe chars survives roundtrip without truncation.
    const longTitle = 'Attention: Is All You Need? A Very Long Canonical Title That Exceeds Eighty Characters Easily 2026';
    const longNote = f.noteStore.createNote({
      title: longTitle,
      content: 'Long title body',
      tags: ['llm'],
      pageKind: 'paper-card',
    });
    const sync1 = await f.noteVault.syncNow();
    assert.equal(sync1.exported, 1);

    const exportedFiles = readFileSync(path.join(f.vaultDir, '.paperquay-vault.json'), 'utf8');
    const relPath = JSON.parse(exportedFiles).files[longNote.id];
    const absPath = path.join(f.vaultDir, relPath);
    const decoded = decodeFrontmatter(readFileSync(absPath, 'utf8'));
    assert.equal(decoded.fields.title, longTitle);

    // 3. mtimeMs drift without content/path change must NOT re-import or clobber DB.
    const future = new Date(Date.now() + 120_000);
    utimesSync(absPath, future, future);
    f.noteStore.updateNote({ id: longNote.id, patch: { content: 'Updated inside app' } });
    const syncDrift = await f.noteVault.syncNow();
    assert.equal(syncDrift.imported, 0);
    assert.equal(syncDrift.conflicts, 0);
    assert.equal(f.noteStore.getNote({ id: longNote.id }).contentText, 'Updated inside app');

    // 4. Metadata-only edit (multiline YAML tags + pageKind) + folder move in Vault sync cleanly.
    const currentRaw = readFileSync(absPath, 'utf8');
    const updatedYaml = currentRaw
      .replace(/tags:.*\n/, 'tags:\n  - llm\n  - obsidian-prop\n')
      .replace(/pageKind:.*\n/, 'pageKind: synthesis\n');
    const movedDir = path.join(f.vaultDir, 'MovedFolder');
    mkdirSync(movedDir, { recursive: true });
    const movedAbs = path.join(movedDir, path.basename(absPath));
    writeFileSync(absPath, updatedYaml, 'utf8');
    renameSync(absPath, movedAbs);
    const future2 = new Date(Date.now() + 240_000);
    utimesSync(movedAbs, future2, future2);

    const syncMetaMove = await f.noteVault.syncNow();
    assert.equal(syncMetaMove.updated, 1);
    assert.equal(syncMetaMove.conflicts, 0);
    const reloaded = f.noteStore.getNote({ id: longNote.id });
    assert.equal(reloaded.title, longTitle, 'long canonical title preserved after move + metadata edit');
    assert.deepEqual([...reloaded.tags].sort(), ['llm', 'obsidian-prop']);
    assert.equal(reloaded.pageKind, 'synthesis');
    const movedFolder = f.noteStore.listFolders().find((folder: any) => folder.name === 'MovedFolder');
    assert.ok(movedFolder);
    assert.equal(reloaded.folderId, movedFolder.id);
    assert.ok(existsSync(movedAbs));

    // Revision captured on Vault external overwrite.
    const revs = f.noteStore.listRevisions({ noteId: longNote.id });
    assert.ok(revs.some((rev: any) => rev.reason === 'vault_overwrite'));

    // 5. CRLF file never triggers infinite rewrite on subsequent syncs.
    const lfContent = readFileSync(movedAbs, 'utf8');
    writeFileSync(movedAbs, lfContent.replace(/\r?\n/g, '\r\n'), 'utf8');
    const syncCrlf = await f.noteVault.syncNow();
    assert.equal(syncCrlf.exported, 0);
    assert.equal(syncCrlf.imported, 0);
    assert.equal(syncCrlf.conflicts, 0);
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('NOTE-04: taskList/taskItem roundtrips bidirectionally and Vault renders read-only anchor excerpt while keeping anchors[] immutable', async () => {
  const f = createFixture();
  try {
    const anchor = {
      id: 'anc-ro-1',
      paperId: 'paper-1',
      label: 'P9',
      sourceTitle: 'Tiltrotor Design',
      excerpt: 'Original measured thrust coefficient is 0.0124.',
      source: 'blocks',
      pageIndex: 8,
      createdAt: 1,
    };
    const checklistDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Checklist' }] },
        {
          type: 'taskList',
          content: [
            { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Verify mesh convergence' }] }] },
            { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Run hover case' }] }] },
          ],
        },
        {
          type: 'noteAnchorBlock',
          attrs: {
            anchorId: anchor.id,
            label: anchor.label,
            sourceTitle: anchor.sourceTitle,
            excerpt: anchor.excerpt,
          },
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Synthesis note' }] },
      ],
    };

    const md = serializeNoteMarkdown({ contentJson: checklistDoc, anchors: [anchor] }, new Map());
    assert.match(md, /- \[ \] Verify mesh convergence/);
    assert.match(md, /- \[x\] Run hover case/);
    assert.match(md, /> 📎 \[P9\]\(paperquay:\/\/anchor\/anc-ro-1\)\n> Original measured thrust coefficient is 0\.0124\./);

    const parsed = parseMarkdownToTiptap(md, { anchors: [anchor] });
    assert.deepEqual(
      parsed.content.map((n: any) => n.type),
      ['heading', 'taskList', 'noteAnchorBlock', 'paragraph'],
    );
    assert.equal(parsed.content[1].content[0].type, 'taskItem');
    assert.equal(parsed.content[1].content[0].attrs.checked, false);
    assert.equal(parsed.content[1].content[1].attrs.checked, true);
    assert.equal(parsed.content[2].attrs.excerpt, anchor.excerpt);

    // Full Vault sync roundtrip: Obsidian checks item 1 and tries to tamper with anchor excerpt.
    const note = f.noteStore.createNote({
      title: 'Checklist Vault',
      anchors: [anchor],
      contentJson: checklistDoc,
    });
    await f.noteVault.syncNow();
    const filePath = path.join(f.vaultDir, 'Checklist Vault.md');
    const exported = readFileSync(filePath, 'utf8');
    assert.ok(exported.includes('> Original measured thrust coefficient is 0.0124.'));

    const edited = exported
      .replace('- [ ] Verify mesh convergence', '- [x] Verify mesh convergence')
      .replace('Original measured thrust coefficient is 0.0124.', 'TAMPERED IN OBSIDIAN');
    writeFileSync(filePath, edited, 'utf8');
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    const synced = await f.noteVault.syncNow();
    assert.equal(synced.updated, 1);
    const reloaded = f.noteStore.getNote({ id: note.id });
    assert.deepEqual(
      reloaded.contentJson.content.map((n: any) => n.type),
      ['heading', 'taskList', 'noteAnchorBlock', 'paragraph'],
      'read-only excerpt lines must not create a duplicate blockquote',
    );
    assert.equal(reloaded.contentJson.content[1].content[0].attrs.checked, true);
    assert.equal(reloaded.anchors[0].excerpt, anchor.excerpt);
    assert.equal(reloaded.contentJson.content[2].attrs.excerpt, anchor.excerpt);
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('NOTE-07: AST link extraction skips codeBlock, inline code mark, and noteAnchorBlock while preserving real prose links', () => {
  const f = createFixture();
  try {
    const codeTarget = f.noteStore.createNote({ id: 'note-code-target', title: 'CodeTarget', content: 'target' });
    const liveTarget = f.noteStore.createNote({ id: 'note-live-target', title: 'LiveTarget', content: 'target' });

    const note = f.noteStore.createNote({
      title: 'AST Link Isolation',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'codeBlock',
            attrs: { language: 'ts' },
            content: [{ type: 'text', text: '/** @param foo [[CodeTarget]] */\nconst x = "@paper_fake";' }],
          },
          {
            type: 'noteAnchorBlock',
            attrs: {
              anchorId: 'anc-1',
              label: 'P1',
              excerpt: 'Author @paper_anchor mentions [[CodeTarget]]',
            },
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Nested @paper_nested [[CodeTarget]]' }] },
            ],
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Inline code: ' },
              { type: 'text', text: '@param_inline [[CodeTarget]]', marks: [{ type: 'code' }] },
              { type: 'text', text: ' and prose link [[LiveTarget]] referencing ' },
              { type: 'paperReference', attrs: { paperId: 'paper-real-1', label: 'Real Paper' } },
              { type: 'text', text: ' plus @paper_prose_2' },
            ],
          },
        ],
      },
    });

    assert.deepEqual(note.linkedNoteIds, [liveTarget.id]);
    assert.equal(note.linkedNoteIds.includes(codeTarget.id), false);
    assert.deepEqual([...note.linkedPaperIds].sort(), ['paper-real-1', 'paper_prose_2']);

    // Plain-text fallback also strips fenced/inline code and anchor lines.
    const plain = f.noteStore.createNote({
      title: 'Plain Fallback Links',
      content: [
        '> 📎 [P1](paperquay://anchor/a1) @paper_anchor [[CodeTarget]]',
        '```js',
        '@param_fenced [[CodeTarget]]',
        '```',
        'Use `@inline_code` and `[[CodeTarget]]`, see [[LiveTarget]] and @paper_plain_1.',
      ].join('\n'),
      contentJson: null,
    });
    assert.deepEqual(plain.linkedNoteIds, [liveTarget.id]);
    assert.deepEqual(plain.linkedPaperIds, ['paper_plain_1']);
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('NOTE-06: noteProse and FTS5 include wikiLink, hashTag, inlineMath, and blockMath atom text', () => {
  const f = createFixture();
  try {
    const doc = {
      type: 'doc',
      content: [
        { type: 'noteAnchorBlock', attrs: { anchorId: 'a1', excerpt: 'SECRET_ANCHOR_ONLY' } },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Relates to ' },
            { type: 'wikiLink', attrs: { noteId: 'n-other', label: 'BladeElementTheory' } },
            { type: 'text', text: ' tagged ' },
            { type: 'hashTag', attrs: { tag: 'aeroacoustics' } },
            { type: 'text', text: ' with formula ' },
            { type: 'inlineMath', attrs: { latex: '\\alpha_i + \\beta_0' } },
          ],
        },
        {
          type: 'blockMath',
          attrs: { latex: 'C_T = \\frac{T}{\\rho A (\\Omega R)^2}' },
        },
      ],
    };

    const prose = noteProse({ contentJson: doc });
    assert.ok(prose.includes('BladeElementTheory'));
    assert.ok(prose.includes('#aeroacoustics'));
    assert.ok(prose.includes('\\alpha_i + \\beta_0'));
    assert.ok(prose.includes('C_T = \\frac{T}{\\rho A (\\Omega R)^2}'));
    assert.equal(prose.includes('SECRET_ANCHOR_ONLY'), false);

    const chunks = chunkNote({ id: 'n1', title: 'Math Note', contentJson: doc });
    assert.ok(chunks[0].text.includes('BladeElementTheory'));
    assert.ok(chunks[0].text.includes('\\Omega R'));

    const created = f.noteStore.createNote({
      title: 'Math FTS Note',
      contentJson: doc,
    });
    assert.ok(f.noteStore.searchNotes({ query: 'BladeElementTheory' }).rows.some((r: any) => r.id === created.id));
    assert.ok(f.noteStore.searchNotes({ query: 'aeroacoustics' }).rows.some((r: any) => r.id === created.id));
    assert.ok(f.noteStore.searchNotes({ query: 'Omega' }).rows.some((r: any) => r.id === created.id));
  } finally {
    f.noteStore.close();
    cleanupDir(f.dir);
  }
});

test('NOTE-05: MCP get_note filters deleted links, update_note preserves immutable anchor excerpt & records mcp_update revision, and resolves >500 notes via listAllNotes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-b4-mcp-notes-'));
  try {
    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const anchor = {
      id: 'anc-mcp-1',
      paperId: 'global-notes',
      label: 'P3',
      sourceTitle: 'Wake Model',
      excerpt: 'Immutable canonical excerpt from paper.',
      source: 'blocks',
      pageIndex: 2,
      createdAt: 1,
    };

    // Create 505 notes so the oldest target falls outside listNotes default 500-item window.
    let oldestTargetId = '';
    const noteStore = createNoteStore({
      dataDir: dir,
      notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
    });
    try {
      const oldest = noteStore.createNote({
        id: 'note-oldest-505',
        title: 'UniqueOldestTarget505',
        content: 'oldest',
      });
      oldestTargetId = oldest.id;
      for (let i = 0; i < 504; i += 1) {
        noteStore.createNote({
          title: `Filler Note ${i}`,
          content: `filler ${i}`,
        });
      }
      const deletedTarget = noteStore.createNote({
        id: 'note-deleted-target',
        title: 'DeletedLinkTarget',
        content: 'bye',
      });
      const guarded = noteStore.createNote({
        id: 'note-mcp-guarded',
        title: 'Guarded Note',
        anchors: [anchor],
        contentJson: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'wikiLink', attrs: { noteId: deletedTarget.id, label: deletedTarget.title } },
                { type: 'text', text: ' ' },
                { type: 'wikiLink', attrs: { noteId: oldestTargetId, label: 'UniqueOldestTarget505' } },
              ],
            },
            {
              type: 'noteAnchorBlock',
              attrs: {
                anchorId: anchor.id,
                label: anchor.label,
                sourceTitle: anchor.sourceTitle,
                excerpt: anchor.excerpt,
              },
            },
          ],
        },
      });
      noteStore.deleteNote({ id: deletedTarget.id });
      assert.ok(guarded.id);
    } finally {
      noteStore.close();
    }

    // 1. get_note filters soft-deleted link target.
    const fetched = service.getNote({ noteId: 'note-mcp-guarded' });
    assert.deepEqual(
      fetched.note.links.map((link: any) => link.noteId),
      [oldestTargetId],
    );

    // 2. MCP create_note resolves [[UniqueOldestTarget505]] beyond the 500-item listNotes cap.
    const createdViaMcp = service.createNote({
      title: 'MCP Link Beyond 500',
      content: 'Links to [[UniqueOldestTarget505]].',
    });
    const createdFetched = service.getNote({ noteId: createdViaMcp.noteId });
    assert.deepEqual(
      createdFetched.note.links.map((link: any) => link.noteId),
      [oldestTargetId],
    );

    // 3. MCP update_note with tampered contentJson restores canonical excerpt & writes mcp_update revision.
    const tamperedDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Updated analysis by agent' }] },
        {
          type: 'noteAnchorBlock',
          attrs: {
            anchorId: anchor.id,
            label: anchor.label,
            sourceTitle: 'Tampered Title',
            excerpt: 'AGENT TAMPERED EXCERPT',
          },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AGENT TAMPERED NESTED' }] }],
        },
      ],
    };
    service.updateNote({
      noteId: 'note-mcp-guarded',
      contentJson: tamperedDoc,
    });

    const afterMcp = service.getNote({ noteId: 'note-mcp-guarded' });
    const anchorBlock = afterMcp.note.contentJson.content.find((n: any) => n.type === 'noteAnchorBlock');
    assert.equal(anchorBlock.attrs.excerpt, 'Immutable canonical excerpt from paper.');
    assert.equal(anchorBlock.attrs.sourceTitle, 'Wake Model');
    assert.equal(anchorBlock.content[0].content[0].text, 'Immutable canonical excerpt from paper.');
    assert.equal(afterMcp.note.anchors[0].excerpt, 'Immutable canonical excerpt from paper.');

    const verifyStore = createNoteStore({
      dataDir: dir,
      notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
    });
    try {
      const revisions = verifyStore.listRevisions({ noteId: 'note-mcp-guarded' });
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0].reason, 'mcp_update');
      assert.equal(revisions[0].title, 'Guarded Note');
    } finally {
      verifyStore.close();
    }
  } finally {
    cleanupDir(dir);
  }
});
