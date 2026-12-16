import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

// Windows 上杀毒/索引软件可能短暂持有临时目录句柄（与 tests/knowledgeMcpWrite.test.ts 一致）。
function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setup(isAppRunning: () => boolean | null = () => false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-notes-test-'));
  // 笔记目标校验要求 paper 真实存在；为既有 paperId 用例建立最小文库。
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const libraryStore = createLibraryStore({
    dataDir: dir,
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
  });
  const library = libraryStore.load();
  const timestamp = Date.now();
  for (const [paperId, title] of [['paper-1', 'Paper One'], ['paper-2', 'Paper Two']]) {
    library.papers.push({
      id: paperId,
      title,
      titleZh: null,
      year: '2024',
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      itemType: 'journalArticle',
      publisher: null,
      institution: null,
      reportNumber: null,
      volume: null,
      issue: null,
      pages: null,
      isbn: null,
      issn: null,
      keywords: [],
      importedAt: timestamp,
      updatedAt: timestamp,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [],
    });
  }
  libraryStore.save(library);
  libraryStore.close();
  const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning });
  return { dir, service };
}

test('create_note 创建笔记并自动抽取标签与 wiki 双链', () => {
  const { dir, service } = setup();
  try {
    // 先建目标笔记：[[标题]] 双链只在目标笔记已存在时解析成链接。
    const target = service.createNote({ title: 'Attention 机制', content: '目标笔记' });
    const created = service.createNote({
      title: 'KV Cache',
      content: '键值缓存。#llm 参考 [[Attention 机制]]',
      tags: ['#inference', 'llm'],
    });

    assert.ok(created.noteId.startsWith('note_'));
    assert.equal(created.note.title, 'KV Cache');
    assert.equal(created.note.paperId, 'global-notes');
    assert.deepEqual([...created.note.tags].sort(), ['inference', 'llm']);
    assert.deepEqual(created.note.linkedNoteIds, [target.noteId]);
    const page = service.getNote({ noteId: created.noteId, limit: 5 });
    assert.equal(page.note.contentText.length, 5);
    assert.equal(page.note.nextOffset, 5);
    assert.deepEqual(page.note.tags.sort(), ['inference', 'llm']);
    assert.equal(page.note.links[0].noteId, target.noteId);
    assert.equal(service.getNote({ noteId: created.noteId, offset: 5 }).note.nextOffset, null);
    assert.throws(() => service.getNote({ noteId: created.noteId, limit: 20001 }), /limit/);
    assert.equal(service.getNote({ noteId: 'missing' }).note, null);
    const stored = service.withWritableNoteStore((store: any) => store.getNote({ id: created.noteId }));
    assert.equal(stored.contentJson.type, 'doc');
    assert.ok(stored.contentJson.content[0].content.some((node: any) => node.type === 'hashTag'));
    assert.ok(stored.contentJson.content[0].content.some((node: any) => node.type === 'wikiLink'));

    // search_notes 只读路径能立刻查到
    const found = service.searchNotes({ query: '键值缓存' });
    assert.equal(found.total, 1);
    assert.equal(found.notes[0].id, created.noteId);
  } finally {
    cleanupDir(dir);
  }
});

test('create_note 拒绝空内容与非法类型', () => {
  const { dir, service } = setup();
  try {
    assert.throws(() => service.createNote({}), /non-empty title or content/);
    assert.throws(() => service.createNote({ title: 'X', type: 'weird' }), /Unsupported note type/);
    assert.throws(() => service.createNote({ title: 'X', pageKind: 'weird' }), /Unsupported note page kind/);
  } finally {
    cleanupDir(dir);
  }
});

test('create_note 的 pageKind 可写入、回读并参与过滤', () => {
  const { dir, service } = setup();
  try {
    const created = service.createNote({ title: '概念页', content: '内容', pageKind: 'concept' });
    assert.equal(created.note.pageKind, 'concept');
    const stored = service.withWritableNoteStore((store: any) => store.getNote({ id: created.noteId }));
    assert.equal(stored.pageKind, 'concept');
    assert.equal(service.searchNotes({ pageKind: 'concept' }).notes[0].id, created.noteId);
    assert.throws(() => service.searchNotes({ pageKind: 'bad-kind' }), /Unsupported note page kind/);
  } finally {
    cleanupDir(dir);
  }
});

test('search_notes 走 FTS 时支持中文、多关键词以及 pageKind/paperId 组合过滤', () => {
  const { dir, service } = setup();
  try {
    const target = service.createNote({
      title: '中文检索',
      content: '键值缓存 分层检索',
      paperId: 'paper-1',
      pageKind: 'concept',
    });
    service.createNote({
      title: '同样关键词',
      content: '键值缓存 分层检索',
      paperId: 'paper-2',
      pageKind: 'concept',
    });
    service.createNote({
      title: '其他页面',
      content: '键值缓存 分层检索',
      paperId: 'paper-1',
      pageKind: 'excerpt',
    });

    const found = service.searchNotes({
      query: '键值缓存 分层检索',
      paperId: 'paper-1',
      pageKind: 'concept',
    });
    assert.equal(found.total, 1);
    assert.equal(found.notes[0].id, target.noteId);
    assert.equal(found.notes[0].pageKind, 'concept');
    assert.equal(found.notes[0].paperId, 'paper-1');
  } finally {
    cleanupDir(dir);
  }
});

test('search_notes 的 FTS 排序在并列时间下按 id 稳定', () => {
  const { dir, service } = setup();
  try {
    const first = service.createNote({ title: 'B', content: '稳定排序关键词' });
    const second = service.createNote({ title: 'A', content: '稳定排序关键词' });
    const db = new DatabaseSync(path.join(dir, 'paperquay-notes.sqlite'));
    try {
      db.prepare('UPDATE notes SET created_at = 100, updated_at = 200 WHERE id IN (?, ?)')
        .run(first.noteId, second.noteId);
    } finally {
      db.close();
    }

    const found = service.searchNotes({ query: '稳定排序关键词' });
    assert.deepEqual(
      found.notes.map((note: any) => note.id),
      [first.noteId, second.noteId].sort(),
    );
  } finally {
    cleanupDir(dir);
  }
});

test('search_notes 在 notes_fts 缺失时回退 LIKE', () => {
  const { dir, service } = setup();
  try {
    const created = service.createNote({ title: 'LIKE 兜底', content: '缺失虚表仍可检索' });
    const db = new DatabaseSync(path.join(dir, 'paperquay-notes.sqlite'));
    try {
      db.exec('DROP TABLE notes_fts');
    } finally {
      db.close();
    }

    const found = service.searchNotes({ query: '缺失虚表' });
    assert.equal(found.total, 1);
    assert.equal(found.notes[0].id, created.noteId);
  } finally {
    cleanupDir(dir);
  }
});

test('update_note 局部更新并重建富文本 JSON', () => {
  const { dir, service } = setup();
  try {
    const created = service.createNote({ title: '旧标题', content: '旧正文', tags: ['a'] });
    const updated = service.updateNote({
      noteId: created.noteId,
      title: '新标题',
      content: '新正文 #new',
      tags: ['b'],
    });

    assert.equal(updated.note.title, '新标题');
    assert.equal(updated.note.content, '新正文 #new');
    assert.deepEqual([...updated.note.tags].sort(), ['b', 'new']);
    const stored = service.withWritableNoteStore((store: any) => store.getNote({ id: created.noteId }));
    assert.equal(stored.contentJson.type, 'doc');
    assert.equal(stored.contentJson.content[0].content[1].attrs.tag, 'new');

    // 未提供的字段保持不变——只传 title 不应动正文
    const retitled = service.updateNote({ noteId: created.noteId, title: '再改标题' });
    assert.equal(retitled.note.content, '新正文 #new');

    assert.throws(() => service.updateNote({ noteId: created.noteId }), /at least one of/);
    assert.throws(() => service.updateNote({ noteId: 'note_missing', title: 'X' }), /does not exist/);
  } finally {
    cleanupDir(dir);
  }
});

test('update_note 支持更新与清空 pageKind（白名单校验）', () => {
  const { dir, service } = setup();
  try {
    const created = service.createNote({ title: '概念页', content: '内容', pageKind: 'concept' });
    const updated = service.updateNote({ noteId: created.noteId, pageKind: 'qa' });
    assert.equal(updated.note.pageKind, 'qa');

    const cleared = service.updateNote({ noteId: created.noteId, pageKind: '' });
    assert.equal(cleared.note.pageKind ?? null, null);

    assert.throws(
      () => service.updateNote({ noteId: created.noteId, pageKind: 'bad-kind' }),
      /Unsupported note page kind/,
    );
  } finally {
    cleanupDir(dir);
  }
});

test('delete_note 软删除并移出 FTS 与搜索', () => {
  const { dir, service } = setup();
  try {
    const created = service.createNote({ title: '待删除', content: '会被删掉' });
    const deleted = service.deleteNote({ noteId: created.noteId });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.title, '待删除');

    const found = service.searchNotes({ query: '会被删掉' });
    assert.equal(found.total, 0);

    assert.throws(() => service.deleteNote({ noteId: created.noteId }), /does not exist/);
  } finally {
    cleanupDir(dir);
  }
});

test('list_note_tags/list_note_folders 在 notes 库缺失时返回空结果且不创建数据库', () => {
  const { dir, service } = setup();
  const notesDbPath = path.join(dir, 'paperquay-notes.sqlite');
  try {
    assert.equal(existsSync(notesDbPath), false);
    assert.deepEqual(service.listNoteTags(), { tags: [], total: 0 });
    assert.deepEqual(service.listNoteTags({ paperId: 'paper-1' }), { tags: [], total: 0 });
    assert.deepEqual(service.listNoteFolders(), { folders: [], total: 0 });
    assert.equal(existsSync(notesDbPath), false);
    assert.equal(existsSync(`${notesDbPath}-wal`), false);
    assert.equal(existsSync(`${notesDbPath}-shm`), false);
  } finally {
    cleanupDir(dir);
  }
});

test('create_note/update_note 在校验事务内拒绝不存在的 paper 与 folder', () => {
  const { dir, service } = setup();
  try {
    assert.throws(
      () => service.createNote({ title: 'bad paper', paperId: 'missing-paper' }),
      (error: any) => error.code === 'PAPER_NOT_FOUND'
        && /Paper does not exist: missing-paper/.test(error.message),
    );
    assert.throws(
      () => service.createNote({ title: 'bad folder', folderId: 'missing-folder' }),
      (error: any) => error.code === 'FOLDER_NOT_FOUND'
        && /Folder does not exist: missing-folder/.test(error.message),
    );
    assert.equal(service.searchNotes({ query: 'bad' }).total, 0);

    const globalNote = service.createNote({ title: 'global ok', paperId: 'global-notes' });
    assert.equal(globalNote.note.paperId, 'global-notes');
    const paperNote = service.createNote({ title: 'paper ok', paperId: 'paper-1' });
    assert.equal(paperNote.note.paperId, 'paper-1');

    const folder = service.createNoteFolder({ name: 'Valid folder' });
    const inFolder = service.createNote({ title: 'folder ok', folderId: folder.folderId });
    assert.equal(inFolder.note.folderId, folder.folderId);

    assert.throws(
      () => service.updateNote({ noteId: paperNote.noteId, folderId: 'missing-folder' }),
      (error: any) => error.code === 'FOLDER_NOT_FOUND',
    );
    assert.equal(service.getNote({ noteId: paperNote.noteId }).note.folderId, null);
  } finally {
    cleanupDir(dir);
  }
});

test('create_note rejects a paper target when the library database is missing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-notes-bare-'));
  const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
  try {
    assert.throws(
      () => service.createNote({ title: 'no library', paperId: 'paper-1' }),
      (error: any) => error.code === 'PAPER_NOT_FOUND',
    );
    // global-notes 是唯一不需要文库目标存在的合法值。
    assert.equal(service.createNote({ title: 'global' }).note.paperId, 'global-notes');
  } finally {
    cleanupDir(dir);
  }
});

test('list_note_tags 聚合标签计数', () => {
  const { dir, service } = setup();
  try {
    service.createNote({ title: 'N1', content: '正文', tags: ['llm', 'agent'] });
    service.createNote({ title: 'N2', content: '正文', tags: ['llm'] });
    const { tags, total } = service.listNoteTags();
    assert.equal(total, 2);
    const llm = tags.find((entry: any) => entry.tag === 'llm');
    assert.equal(llm.count, 2);
  } finally {
    cleanupDir(dir);
  }
});

test('文件夹工具：创建/重命名/移动笔记/级联删除归入未分类', () => {
  const { dir, service } = setup();
  try {
    const parent = service.createNoteFolder({ name: '论文笔记' });
    const child = service.createNoteFolder({ name: '深度模型', parentId: parent.folderId });

    const { folders, total } = service.listNoteFolders();
    assert.equal(total, 2);
    assert.equal(folders.find((f: any) => f.id === child.folderId).parentId, parent.folderId);

    const renamed = service.renameNoteFolder({ folderId: parent.folderId, name: '读论文' });
    assert.equal(renamed.folder.name, '读论文');

    // 笔记创建时进文件夹，之后可移动到未分类
    const note = service.createNote({ title: 'N', content: '正文', folderId: child.folderId });
    assert.equal(note.note.folderId, child.folderId);
    const moved = service.updateNote({ noteId: note.noteId, folderId: '' });
    assert.equal(moved.note.folderId, null);
    const movedBack = service.updateNote({ noteId: note.noteId, folderId: child.folderId });
    assert.equal(movedBack.note.folderId, child.folderId);

    const deleted = service.deleteNoteFolder({ folderId: parent.folderId });
    assert.deepEqual(new Set(deleted.deletedFolderIds), new Set([parent.folderId, child.folderId]));
    assert.equal(service.listNoteFolders().total, 0);
    // 笔记归入未分类而非被删除
    const found = service.searchNotes({ query: '正文' });
    assert.equal(found.total, 1);

    assert.throws(() => service.createNoteFolder({ name: '' }), /non-empty name/);
    assert.throws(
      () => service.createNoteFolder({ name: '孤儿', parentId: 'missing' }),
      /Parent folder does not exist/,
    );
    assert.throws(() => service.deleteNoteFolder({ folderId: 'missing' }), /Folder does not exist/);
  } finally {
    cleanupDir(dir);
  }
});

test('文件夹写工具同样走写护栏', () => {
  const { dir } = setup();
  const guarded = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => true });
  try {
    assert.throws(() => guarded.createNoteFolder({ name: 'X' }), /正在运行，已拒绝写入/);
    assert.throws(() => guarded.renameNoteFolder({ folderId: 'f1', name: 'X' }), /正在运行，已拒绝写入/);
    assert.throws(() => guarded.deleteNoteFolder({ folderId: 'f1' }), /正在运行，已拒绝写入/);
    const forced = guarded.createNoteFolder({ name: 'X', allowWhileAppRunning: true });
    assert.ok(forced.folderId);
  } finally {
    cleanupDir(dir);
  }
});

test('笔记写工具复用写护栏：运行时拒绝、可覆盖、PAPERQUAY_MCP_WRITE=off 全局只读', () => {
  const { dir } = setup();
  const guarded = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => true });
  try {
    assert.throws(() => guarded.createNote({ title: 'X', content: 'c' }), /正在运行，已拒绝写入/);
    assert.throws(() => guarded.updateNote({ noteId: 'note_1', title: 'X' }), /正在运行，已拒绝写入/);
    assert.throws(() => guarded.deleteNote({ noteId: 'note_1' }), /正在运行，已拒绝写入/);

    const forced = guarded.createNote({ title: 'X', content: 'c', allowWhileAppRunning: true });
    assert.ok(forced.noteId.startsWith('note_'));

    process.env.PAPERQUAY_MCP_WRITE = 'off';
    try {
      assert.throws(
        () => guarded.createNote({ title: 'Y', content: 'c', allowWhileAppRunning: true }),
        /PAPERQUAY_MCP_WRITE=off/,
      );
    } finally {
      delete process.env.PAPERQUAY_MCP_WRITE;
    }
  } finally {
    cleanupDir(dir);
  }
});

test('runtime note writes require versions and reject stale updates', () => {
  const { dir, service } = setup(() => true);
  try {
    const created = service.createNote({ title: 'Versioned', content: 'Body', allowWhileAppRunning: true });
    const current = service.getNote({ noteId: created.noteId }).note;

    assert.throws(
      () => service.updateNote({ noteId: created.noteId, title: 'No version', allowWhileAppRunning: true }),
      (error: any) => error.code === 'NOTE_CONFLICT' && /requires expectedUpdatedAt/.test(error.message),
    );

    const updated = service.updateNote({
      noteId: created.noteId,
      title: 'Versioned v2',
      expectedUpdatedAt: current.updatedAt,
      allowWhileAppRunning: true,
    });
    assert.ok(updated.updatedAt > current.updatedAt);

    assert.throws(
      () => service.updateNote({
        noteId: created.noteId,
        title: 'Stale',
        expectedUpdatedAt: current.updatedAt,
        allowWhileAppRunning: true,
      }),
      (error: any) => error.code === 'NOTE_CONFLICT' && error.details.currentUpdatedAt === updated.updatedAt,
    );

    assert.throws(
      () => service.deleteNote({ noteId: created.noteId, allowWhileAppRunning: true }),
      (error: any) => error.code === 'NOTE_CONFLICT',
    );
    const removed = service.deleteNote({
      noteId: created.noteId,
      expectedUpdatedAt: updated.updatedAt,
      allowWhileAppRunning: true,
    });
    assert.equal(removed.deleted, true);
  } finally {
    cleanupDir(dir);
  }
});

test('content updates must preserve every existing anchor link', () => {
  const { dir, service } = setup();
  try {
    const { createNoteStore } = require('../electron/backend/noteStore.cjs');
    const store = createNoteStore({ notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite') });
    const note = store.createNote({
      paperId: 'paper-1',
      type: 'highlight',
      title: 'Anchored',
      content: 'Original excerpt',
      contentText: 'Original excerpt',
      anchors: [{
        id: 'anchor-1',
        paperId: 'paper-1',
        label: 'P1',
        sourceTitle: 'Paper',
        excerpt: 'quoted text',
        source: 'pdf',
        pageIndex: 0,
        blockId: 'block-1',
        createdAt: 1,
      }],
    });
    store.close();

    assert.throws(
      () => service.updateNote({ noteId: note.id, content: 'Rewritten without anchors' }),
      (error: any) => error.code === 'NOTE_ANCHOR_MISSING' && error.details.missingAnchorIds.includes('anchor-1'),
    );

    const updated = service.updateNote({
      noteId: note.id,
      content: 'Rewritten with anchor [P1](paperquay://anchor/anchor-1)',
    });
    assert.match(updated.note.content, /paperquay:\/\/anchor\/anchor-1/);
    const reread = service.getNote({ noteId: note.id }).note;
    assert.equal(reread.anchors.length, 1);
  } finally {
    cleanupDir(dir);
  }
});

test('folder cascade delete validates all affected versions and returns affected notes', () => {
  const { dir, service } = setup(() => true);
  try {
    const parent = service.createNoteFolder({ name: 'Parent', allowWhileAppRunning: true }).folderId;
    const child = service.createNoteFolder({ name: 'Child', parentId: parent, allowWhileAppRunning: true }).folderId;
    const note = service.createNote({ title: 'In child', content: 'Body', folderId: child, allowWhileAppRunning: true });

    const before = service.listNoteFolders().folders;
    const parentVersion = before.find((folder: any) => folder.id === parent).updatedAt;
    const staleChildVersion = before.find((folder: any) => folder.id === child).updatedAt;
    service.renameNoteFolder({
      folderId: child,
      name: 'Child renamed',
      expectedUpdatedAt: staleChildVersion,
      allowWhileAppRunning: true,
    });

    assert.throws(
      () => service.deleteNoteFolder({
        folderId: parent,
        expectedUpdatedAt: parentVersion,
        expectedFolderVersions: { [parent]: parentVersion, [child]: staleChildVersion },
        allowWhileAppRunning: true,
      }),
      (error: any) => error.code === 'NOTE_CONFLICT',
    );
    assert.ok(service.listNoteFolders().folders.some((folder: any) => folder.id === child));

    const fresh = service.listNoteFolders().folders;
    const versions = Object.fromEntries(fresh.map((folder: any) => [folder.id, folder.updatedAt]));
    const removed = service.deleteNoteFolder({
      folderId: parent,
      expectedUpdatedAt: versions[parent],
      expectedFolderVersions: { [parent]: versions[parent], [child]: versions[child] },
      allowWhileAppRunning: true,
    });
    assert.deepEqual(removed.deletedFolderIds.sort(), [parent, child].sort());
    assert.deepEqual(removed.affectedNoteIds, [note.noteId]);
    assert.ok(removed.notes[0].updatedAt > 0);
    assert.equal(service.getNote({ noteId: note.noteId }).note.folderId, null);
  } finally {
    cleanupDir(dir);
  }
});

test('note writes advance the external notes revision marker', () => {
  const { dir, service } = setup();
  try {
    const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
    const before = readExternalWriteMarker(dir).state.notes.revision;
    const note = service.createNote({ title: 'Marker', content: 'Body' });
    const afterCreate = readExternalWriteMarker(dir).state.notes.revision;
    assert.equal(afterCreate, before + 1);

    const current = service.getNote({ noteId: note.noteId }).note;
    service.updateNote({ noteId: note.noteId, title: 'Marker 2', expectedUpdatedAt: current.updatedAt });
    assert.equal(readExternalWriteMarker(dir).state.notes.revision, afterCreate + 1);
  } finally {
    cleanupDir(dir);
  }
});

test('update_note 移除历史 noteAnchorBlock 污染标签后不再复活且 list_note_tags 不包含该标签', () => {
  const { dir, service } = setup();
  try {
    const seeded = service.withWritableNoteStore((store: any) => store.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '含摘录快照笔记',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'noteAnchorBlock',
            attrs: {
              anchorId: 'anchor-p17',
              label: 'P17 · #4',
              sourceLabel: '摘录',
              sourceTitle: 'Sample Paper',
              excerpt: 'PARAGRAPH P17 · #4 编辑 AI 重析原 PDF 切片',
            },
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '真实正文 #keep_me' }],
          },
        ],
      },
      anchors: [{ id: 'anchor-p17', paperId: 'paper-1', label: 'P17', excerpt: 'PARAGRAPH P17 · #4', createdAt: 1 }],
      tags: ['4', 'keep_me'],
    }));

    assert.equal(service.getNote({ noteId: seeded.id }).note.tags.includes('4'), true);

    const updated = service.updateNote({
      noteId: seeded.id,
      tags: ['keep_me'],
      expectedUpdatedAt: seeded.updatedAt,
    });
    assert.deepEqual(updated.note.tags, ['keep_me']);
    assert.deepEqual(service.getNote({ noteId: seeded.id }).note.tags, ['keep_me']);
    assert.deepEqual(service.listNoteTags().tags.map((item: any) => item.tag), ['keep_me']);
  } finally {
    cleanupDir(dir);
  }
});

test('N3: MCP update_note 拒绝在代码块、行内代码或裸文本中伪装 paperquay://anchor/<id> 绕过锚点守卫', () => {
  const { dir, service } = setup();
  try {
    const seeded = service.withWritableNoteStore((store: any) => store.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '锚点守卫测试',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'noteAnchorBlock',
            attrs: { anchorId: 'anc-guard-1', label: 'P2', sourceTitle: 'Paper', excerpt: 'Original excerpt' },
          },
          { type: 'paragraph', content: [{ type: 'text', text: '旧正文' }] },
        ],
      },
      anchors: [{ id: 'anc-guard-1', paperId: 'paper-1', label: 'P2', sourceTitle: 'Paper', excerpt: 'Original excerpt', pageIndex: 1, createdAt: 1 }],
    }));

    const bypassPayloads = [
      '```\npaperquay://anchor/anc-guard-1\n```\n篡改正文',
      '行内伪装 `paperquay://anchor/anc-guard-1` 正文',
      '裸文本伪装 paperquay://anchor/anc-guard-1 正文',
    ];
    for (const content of bypassPayloads) {
      assert.throws(
        () => service.updateNote({
          noteId: seeded.id,
          content,
          expectedUpdatedAt: seeded.updatedAt,
        }),
        (error: any) => error.code === 'NOTE_ANCHOR_MISSING',
      );
    }

    // 合法的块级锚点写法应通过校验并保持 noteAnchorBlock 节点类型。
    service.updateNote({
      noteId: seeded.id,
      content: '> 📎 [P2](paperquay://anchor/anc-guard-1)\n\n更新后的提炼正文',
      expectedUpdatedAt: seeded.updatedAt,
    });
    const reloaded = service.getNote({ noteId: seeded.id, includeContentJson: true }).note;
    assert.equal(reloaded.contentJson.content[0].type, 'noteAnchorBlock');
    assert.equal(reloaded.contentJson.content[0].attrs.anchorId, 'anc-guard-1');
  } finally {
    cleanupDir(dir);
  }
});
