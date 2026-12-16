import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

function createStore() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-notes-store-test-'));
  const store = createNoteStore({
    dataDir,
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
  });

  return { dataDir, store };
}

test('listNotes and listAllNotes use id as a deterministic tiebreaker', () => {
  const { dataDir, store } = createStore();

  try {
    for (const id of ['note-c', 'note-a', 'note-b']) {
      store.createNote({ id, title: id, content: id });
    }

    // 强制三条笔记的排序键完全相同；没有 id tiebreaker 时 SQLite 会按 rowid 返回。
    const db = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
    try {
      db.prepare('UPDATE notes SET is_pinned = 0, updated_at = 1, created_at = 1').run();
    } finally {
      db.close();
    }

    assert.deepEqual(store.listNotes().map((note: any) => note.id), ['note-a', 'note-b', 'note-c']);
    assert.deepEqual(store.listAllNotes().map((note: any) => note.id), ['note-a', 'note-b', 'note-c']);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('updateNote validates a changed linkedPaperId like paperId', () => {
  const { dataDir, store } = createStore();

  try {
    const note = store.createNote({ id: 'note-linked', title: 'Linked', content: '' });
    const assertPaperExists = (paperId: string) => paperId === 'paper-1';

    assert.throws(
      () => store.updateNote({
        id: note.id,
        patch: { linkedPaperId: 'missing-paper' },
        assertPaperExists,
      }),
      (error: any) => error?.code === 'PAPER_NOT_FOUND' && /Paper does not exist/.test(error.message),
    );

    const updated = store.updateNote({
      id: note.id,
      patch: { linkedPaperId: 'paper-1' },
      assertPaperExists,
    });
    assert.equal(updated.linkedPaperId, 'paper-1');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createNote validates linkedPaperId and rolls back when the paper is missing', () => {
  const { dataDir, store } = createStore();

  try {
    const assertPaperExists = (paperId: string) => paperId === 'paper-1';

    // 不存在的 linkedPaperId 与 paperId 同等校验：带 code 拒绝并整体回滚。
    assert.throws(
      () => store.createNote({
        id: 'note-orphan-linked',
        title: '指向不存在文献',
        content: '正文',
        linkedPaperId: 'missing-paper',
        assertPaperExists,
      }),
      (error: any) => error?.code === 'PAPER_NOT_FOUND'
        && /Paper does not exist: missing-paper/.test(error.message),
    );
    assert.equal(store.getNote({ id: 'note-orphan-linked' }), null);
    assert.equal(store.listNotes().length, 0);

    const created = store.createNote({
      id: 'note-valid-linked',
      title: '指向存在的文献',
      content: '正文',
      linkedPaperId: 'paper-1',
      assertPaperExists,
    });
    assert.equal(created.linkedPaperId, 'paper-1');
    assert.equal(store.getNote({ id: 'note-valid-linked' }).linkedPaperId, 'paper-1');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createNote keeps an empty title instead of persisting a localized sentinel', () => {
  const { dataDir, store } = createStore();

  try {
    const note = store.createNote({ id: 'note-untitled', content: '正文', tags: [] });
    assert.equal(note.title, '');
    assert.equal(store.getNote({ id: 'note-untitled' }).title, '');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createNote validates linkedPaperId independently when paperId is already valid', () => {
  const { dataDir, store } = createStore();

  try {
    const assertPaperExists = (paperId: string) => paperId === 'paper-1';

    // paperId 合法时，缺省回退不会再拿 linkedPaperId 当 paperId 校验；
    // linkedPaperId 必须被单独校验，否则会落库一条指向不存在文献的关联。
    assert.throws(
      () => store.createNote({
        id: 'note-linked-orphan-with-paper',
        title: '合法文献 + 非法关联',
        content: '正文',
        paperId: 'paper-1',
        linkedPaperId: 'missing-paper',
        assertPaperExists,
      }),
      (error: any) => error?.code === 'PAPER_NOT_FOUND'
        && /^PAPER_NOT_FOUND: /.test(error.message)
        && /Paper does not exist: missing-paper/.test(error.message),
    );
    assert.equal(store.getNote({ id: 'note-linked-orphan-with-paper' }), null);
    assert.equal(store.listNotes().length, 0);

    const created = store.createNote({
      id: 'note-linked-valid-with-paper',
      title: '合法文献 + 合法关联',
      content: '正文',
      paperId: 'paper-1',
      linkedPaperId: 'paper-1',
      assertPaperExists,
    });
    assert.equal(created.paperId, 'paper-1');
    assert.equal(created.linkedPaperId, 'paper-1');
    assert.equal(store.getNote({ id: 'note-linked-valid-with-paper' }).linkedPaperId, 'paper-1');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('anchors keep blockId/pageIndex across a save and reload', () => {
  const { dataDir, store } = createStore();

  try {
    const created = store.createNote({
      paperId: 'native-library:paper-1',
      type: 'standalone',
      title: '飞机设计的三个阶段',
      content: '正文',
      anchors: [
        {
          id: 'note-polish:paper-1:mineru:page-20-block-3:0',
          paperId: 'paper-1',
          label: 'P20',
          sourceTitle: '民用飞机总体设计',
          excerpt: '飞机这样一个复杂的工程系统的设计过程是一个不断迭代的过程',
          source: 'blocks',
          blockId: 'page-20-block-3',
          pageIndex: 19,
          createdAt: 1,
        },
      ],
    });

    assert.equal(created.anchors.length, 1);
    assert.equal(created.anchors[0].blockId, 'page-20-block-3');
    assert.equal(created.anchors[0].pageIndex, 19);

    // 读回来仍要带上位置，否则引用芯片只能打开文献、无法定位。
    const reloaded = store.getNote({ id: created.id });
    assert.equal(reloaded.anchors.length, 1);
    assert.equal(reloaded.anchors[0].blockId, 'page-20-block-3');
    assert.equal(reloaded.anchors[0].pageIndex, 19);
    assert.equal(reloaded.anchors[0].label, 'P20');
    assert.equal(reloaded.anchors[0].source, 'blocks');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('anchors keep pdfLocation and normalize invalid position fields', () => {
  const { dataDir, store } = createStore();

  try {
    const created = store.createNote({
      paperId: 'native-library:paper-1',
      type: 'highlight',
      title: 'Note',
      content: '',
      anchors: [
        {
          id: 'anchor-pdf',
          paperId: 'paper-1',
          label: 'P8',
          excerpt: 'quoted',
          source: 'pdf',
          blockId: '   ',
          pageIndex: -3,
          pdfLocation: { pageNumber: 8, bbox: [1, 2, 3, 4], bboxCoordinateSystem: 'pdf' },
          createdAt: 1,
        },
      ],
    });

    const [storedAnchor] = created.anchors;
    assert.equal(storedAnchor.blockId, undefined);
    assert.equal(storedAnchor.pageIndex, undefined);
    assert.equal(storedAnchor.pdfLocation.pageNumber, 8);
    assert.deepEqual(storedAnchor.pdfLocation.bbox, [1, 2, 3, 4]);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('note folders support create/list/rename and cascade delete moves notes to uncategorized', () => {
  const { dataDir, store } = createStore();

  try {
    const parent = store.createFolder({ name: '论文笔记' });
    const child = store.createFolder({ name: '深度模型', parentId: parent.id });

    let folders = store.listFolders();
    assert.equal(folders.length, 2);
    assert.equal(folders[0].id, parent.id);
    assert.equal(folders[0].sortOrder, 1);
    assert.equal(folders[1].parentId, parent.id);

    const note = store.createNote({
      paperId: 'native-library:paper-1',
      type: 'standalone',
      title: '子文件夹里的笔记',
      content: '正文',
      folderId: child.id,
    });
    assert.equal(note.folderId, child.id);

    const renamed = store.renameFolder({ id: parent.id, name: '读论文' });
    assert.equal(renamed.name, '读论文');

    const { deletedFolderIds } = store.deleteFolder({ id: parent.id });
    assert.deepEqual(new Set(deletedFolderIds), new Set([parent.id, child.id]));

    folders = store.listFolders();
    assert.equal(folders.length, 0);

    // 笔记不被删除，而是归入未分类。
    const reloaded = store.getNote({ id: note.id });
    assert.equal(reloaded.folderId, null);

    assert.throws(() => store.createFolder({ name: '' }), /folder name is required/);
    assert.throws(
      () => store.createFolder({ name: '孤儿', parentId: 'missing-folder' }),
      /Parent folder does not exist/,
    );
    assert.throws(() => store.deleteFolder({ id: 'missing-folder' }), /Folder does not exist/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('note folders can be created with an explicit id for localStorage migration', () => {
  const { dataDir, store } = createStore();

  try {
    const migrated = store.createFolder({ id: 'note-folder-legacy-1', name: '迁移来的' });
    assert.equal(migrated.id, 'note-folder-legacy-1');

    // 迁移后新建文件夹走自动生成的 id，不与迁移 id 冲突。
    const fresh = store.createFolder({ name: '新建的' });
    assert.notEqual(fresh.id, 'note-folder-legacy-1');
    assert.ok(fresh.id);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('page_kind migrates legacy source types once and remains idempotent', () => {
  const { dataDir, store } = createStore();

  try {
    const highlight = store.createNote({ type: 'highlight', title: '摘录', content: '' });
    const chat = store.createNote({ type: 'ai-chat', title: '问答', content: '' });
    const area = store.createNote({ type: 'area', title: '区域', content: '' });
    const standalone = store.createNote({ type: 'standalone', title: '独立', content: '' });
    store.close();

    const db = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
    db.prepare('UPDATE notes SET page_kind = NULL').run();
    db.close();

    const reopened = createNoteStore({
      dataDir,
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    });
    assert.equal(reopened.getNote({ id: highlight.id }).pageKind, 'excerpt');
    assert.equal(reopened.getNote({ id: chat.id }).pageKind, 'qa');
    assert.equal(reopened.getNote({ id: area.id }).pageKind, null);
    assert.equal(reopened.getNote({ id: standalone.id }).pageKind, null);
    reopened.close();

    const reopenedAgain = createNoteStore({
      dataDir,
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    });
    assert.equal(reopenedAgain.getNote({ id: highlight.id }).pageKind, 'excerpt');
    assert.equal(reopenedAgain.getNote({ id: chat.id }).pageKind, 'qa');
    assert.equal(reopenedAgain.listNotes({ pageKind: 'excerpt' }).length, 1);
    reopenedAgain.close();
  } finally {
    try { store.close(); } catch {}
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('page_kind validates values and filters listNotes', () => {
  const { dataDir, store } = createStore();

  try {
    const concept = store.createNote({ title: '概念', content: '', pageKind: 'concept' });
    store.createNote({ title: '日志', content: '', pageKind: 'log' });
    store.createNote({ title: '无类型', content: '' });

    assert.equal(store.getNote({ id: concept.id }).pageKind, 'concept');
    assert.deepEqual(store.listNotes({ pageKind: 'concept' }).map((note: any) => note.id), [concept.id]);
    assert.throws(
      () => store.createNote({ title: '非法', content: '', pageKind: 'not-a-kind' }),
      /Unsupported note page kind/,
    );
    assert.throws(
      () => store.updateNote({ id: concept.id, patch: { pageKind: 'not-a-kind' } }),
      /Unsupported note page kind/,
    );
    assert.throws(
      () => store.listNotes({ pageKind: 'not-a-kind' }),
      /Unsupported note page kind/,
    );
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('wiki links remain ID-stable across target renames and re-saves', () => {
  const { dataDir, store } = createStore();

  try {
    const target = store.createNote({ title: '原标题', content: '' });
    const source = store.createNote({
      title: '引用方',
      content: '',
      contentText: '[[原标题]]',
      contentJson: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'wikiLink', attrs: { noteId: target.id, id: target.id, label: '原标题' } }],
        }],
      },
    });

    store.updateNote({ id: target.id, patch: { title: '新标题' } });
    const resaved = store.updateNote({
      id: source.id,
      patch: { content: '[[原标题]]', contentText: '[[原标题]]', contentJson: source.contentJson },
    });

    assert.deepEqual(resaved.linkedNoteIds, [target.id]);
    assert.equal(store.getNote({ id: target.id }).title, '新标题');
    assert.equal(store.listBacklinks({ noteId: target.id })[0].sourceNoteId, source.id);

    store.updateNote({ id: target.id, patch: { title: '循环标题' } });
    store.updateNote({ id: target.id, patch: { title: '新标题' } });
    const afterCycle = store.getNote({ id: source.id });
    assert.deepEqual(afterCycle.linkedNoteIds, [target.id]);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('note create/update validate paper and folder targets inside the write transaction', () => {
  const { dataDir, store } = createStore();

  try {
    assert.throws(
      () => store.createNote({ title: '孤儿', content: '', folderId: 'missing-folder' }),
      (error: any) => error.code === 'FOLDER_NOT_FOUND' && /Folder does not exist: missing-folder/.test(error.message),
    );
    assert.throws(
      () => store.createNote({ title: 'MCP 目标', paperId: 'paper-missing', assertPaperExists: () => false }),
      (error: any) => error.code === 'PAPER_NOT_FOUND' && /Paper does not exist: paper-missing/.test(error.message),
    );
    // 校验失败必须整体回滚，不能留下笔记行。
    assert.equal(store.listNotes().length, 0);

    const globalNote = store.createNote({
      title: 'global',
      paperId: 'global-notes',
      assertPaperExists: () => false,
    });
    assert.equal(globalNote.paperId, 'global-notes');

    const paperNote = store.createNote({
      title: 'paper',
      paperId: 'paper-1',
      assertPaperExists: (paperId: string) => paperId === 'paper-1',
    });
    assert.equal(paperNote.paperId, 'paper-1');

    const folder = store.createFolder({ name: 'Folder' });
    const inFolder = store.createNote({ title: 'folder note', content: '', folderId: folder.id });
    assert.equal(inFolder.folderId, folder.id);

    assert.throws(
      () => store.updateNote({ id: paperNote.id, patch: { folderId: 'missing-folder' } }),
      (error: any) => error.code === 'FOLDER_NOT_FOUND',
    );
    assert.equal(store.getNote({ id: paperNote.id }).folderId, null);

    // 历史数据可能已经绑定了不存在的 folder；不改 folder 的更新不应被它阻塞。
    const rawDb = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
    rawDb.prepare('UPDATE notes SET folder_id = ? WHERE id = ?').run('legacy-folder', paperNote.id);
    rawDb.close();
    const updated = store.updateNote({ id: paperNote.id, patch: { title: 'still editable' } });
    assert.equal(updated.title, 'still editable');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('tag extraction from contentJson skips noteAnchorBlock, reference nodes, and code while keeping prose tags and FTS contentText', () => {
  const { dataDir, store } = createStore();

  try {
    const contentJson = {
      type: 'doc',
      content: [
        {
          type: 'noteAnchorBlock',
          attrs: {
            anchorId: 'anchor-polluted',
            label: 'P17 · #4',
            sourceLabel: '摘录 #99',
            sourceTitle: 'Paper #88',
            excerpt: 'PARAGRAPH P17 · #4 编辑 AI 重析原 PDF 切片 Case #2 #secret',
          },
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Nested anchor text #nested_leak' },
                { type: 'hashTag', attrs: { tag: 'nested_hashtag_leak' } },
              ],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'c' },
          content: [{ type: 'text', text: '#include <stdio.h>\n#define CASE_4 #4' }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'noteAnchorLink', attrs: { anchorId: 'anchor-polluted', label: 'P17 · #7' } },
            { type: 'text', text: ' ' },
            { type: 'paperReference', attrs: { paperId: 'paper-1', label: 'Ref #6' } },
            { type: 'text', text: ' 行内代码 ' },
            { type: 'text', text: '#inline_code_tag', marks: [{ type: 'code' }] },
            { type: 'text', text: ' 与正文 #valid_tag 以及 ' },
            { type: 'hashTag', attrs: { tag: 'explicit_node_tag' } },
          ],
        },
      ],
    };

    // 模拟桌面编辑器传入已拼接 noteAnchorBlock 快照的 contentText
    const created = store.createNote({
      title: '锚点与代码标签隔离',
      contentJson,
      contentText: '引用 Paper #88 P17 · #4 PARAGRAPH P17 · #4 编辑 AI 重析原 PDF 切片 Case #2 #secret #valid_tag #explicit_node_tag',
      tags: [],
    });

    assert.deepEqual([...created.tags].sort(), ['explicit_node_tag', 'valid_tag']);
    assert.ok(created.contentText.includes('PARAGRAPH P17 · #4'), 'contentText must stay intact for FTS/preview');

    // 模拟存量已污染标签 #4：用户清空 tags 后再次保存，#4 必须彻底清除、不再复活
    const rawDb = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
    try {
      rawDb.prepare('INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?, ?)').run(created.id, '4');
    } finally {
      rawDb.close();
    }
    assert.ok(store.getNote({ id: created.id }).tags.includes('4'));

    const cleaned = store.updateNote({ id: created.id, patch: { tags: [] } });
    assert.deepEqual([...cleaned.tags].sort(), ['explicit_node_tag', 'valid_tag']);
    assert.equal(cleaned.tags.includes('4'), false);

    // 无 contentJson 的纯文本回退路径仍可正常提取正文标签，并跳过围栏/行内代码与锚点链接行
    const plain = store.createNote({
      title: '纯文本回退',
      content: '> 📎 [P17 · #4](paperquay://anchor/a1)\n```c\n#include <math.h>\n```\n代码 `#code_skip` 正文 #plain_tag',
      contentJson: null,
      tags: [],
    });
    assert.deepEqual(plain.tags, ['plain_tag']);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('body-only contentJson update removes deleted wikiLinks, paper links, and inline tags while keeping explicit metadata tags', () => {
  const { dataDir, store } = createStore();
  const dbPath = path.join(dataDir, 'paperquay-notes.sqlite');

  try {
    const otherNote = store.createNote({ id: 'note-target-n5', title: 'Target Note', content: 'target' });
    const keptNote = store.createNote({ id: 'note-kept-n5', title: 'Kept Note', content: 'kept' });
    const source = store.createNote({
      paperId: 'paper-main',
      linkedPaperId: 'paper-main',
      title: 'Source Note',
      tags: ['meta-tag'],
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'wikiLink', attrs: { noteId: otherNote.id, id: otherNote.id, label: otherNote.title } },
              { type: 'text', text: ' compare ' },
              { type: 'paperReference', attrs: { paperId: 'paper-ref-1', label: 'Ref 1' } },
              { type: 'text', text: ' and @paper-ref-2 with #inlineTag and ' },
              { type: 'hashTag', attrs: { tag: 'inlineNodeTag' } },
            ],
          },
        ],
      },
    });

    assert.equal(source.paperId, 'paper-main');
    assert.equal(source.linkedPaperId, 'paper-main');
    assert.deepEqual(source.linkedNoteIds, [otherNote.id]);
    assert.deepEqual([...source.linkedPaperIds].sort(), ['paper-ref-1', 'paper-ref-2']);
    assert.deepEqual([...source.tags].sort(), ['inlineNodeTag', 'inlineTag', 'meta-tag']);
    assert.equal(store.listBacklinks({ noteId: otherNote.id }).length, 1);
    assert.equal(store.listBacklinks({ noteId: otherNote.id })[0].sourceNoteId, source.id);

    // 纯元数据更新（未改正文）必须保留既有双链、论文关联与全部标签。
    const metadataOnly = store.updateNote({
      id: source.id,
      patch: { title: 'Renamed Source Note' },
    });
    assert.equal(metadataOnly.title, 'Renamed Source Note');
    assert.deepEqual(metadataOnly.linkedNoteIds, [otherNote.id]);
    assert.deepEqual([...metadataOnly.linkedPaperIds].sort(), ['paper-ref-1', 'paper-ref-2']);
    assert.deepEqual([...metadataOnly.tags].sort(), ['inlineNodeTag', 'inlineTag', 'meta-tag']);
    assert.equal(store.listBacklinks({ noteId: otherNote.id }).length, 1);

    // 仅更新正文（不传 linkedNoteIds / linkedPaperIds / tags），删除所有内联双链、论文引用与内联标签。
    const cleaned = store.updateNote({
      id: source.id,
      patch: {
        contentJson: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Clean body without links or inline tags' }],
            },
          ],
        },
      },
    });

    assert.equal(cleaned.paperId, 'paper-main');
    assert.equal(cleaned.linkedPaperId, 'paper-main');
    assert.deepEqual(cleaned.linkedNoteIds, []);
    assert.deepEqual(cleaned.linkedPaperIds, []);
    assert.deepEqual(cleaned.tags, ['meta-tag']);
    assert.deepEqual(store.listBacklinks({ noteId: otherNote.id }), []);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const linkRows = verifyDb.prepare('SELECT target_note_id FROM note_links WHERE source_note_id = ?').all(source.id);
      const paperLinkRows = verifyDb.prepare('SELECT paper_id FROM note_paper_links WHERE note_id = ?').all(source.id);
      const tagRows = verifyDb.prepare('SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag').all(source.id);
      assert.deepEqual(linkRows, []);
      assert.deepEqual(paperLinkRows, []);
      assert.deepEqual(tagRows.map((row: any) => row.tag), ['meta-tag']);
    } finally {
      verifyDb.close();
    }

    // 再次仅更新正文为新的双链/论文引用/内联标签，确保只反映新正文且继续保留显式元数据标签。
    const replaced = store.updateNote({
      id: source.id,
      patch: {
        contentJson: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'wikiLink', attrs: { noteId: keptNote.id, id: keptNote.id, label: keptNote.title } },
                { type: 'text', text: ' ref ' },
                { type: 'paperReference', attrs: { paperId: 'native-library:paper-ref-3', label: 'Ref 3' } },
                { type: 'text', text: ' #freshTag' },
              ],
            },
          ],
        },
        // 模拟 Vault 回导：contentText 用 [1] 而不是 @paperId，依赖 contentJson 提取 paperReference。
        contentText: '[[Kept Note]] ref [1] #freshTag',
      },
    });

    assert.deepEqual(replaced.linkedNoteIds, [keptNote.id]);
    assert.deepEqual(replaced.linkedPaperIds, ['paper-ref-3']);
    assert.deepEqual([...replaced.tags].sort(), ['freshTag', 'meta-tag']);
    assert.deepEqual(store.listBacklinks({ noteId: otherNote.id }), []);
    assert.equal(store.listBacklinks({ noteId: keptNote.id }).length, 1);
    assert.equal(store.listBacklinks({ noteId: keptNote.id })[0].sourceNoteId, source.id);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('plain-text body update clears stale wikiLinks, @paper refs, and inline #tags while preserving explicit tags and overrides', () => {
  const { dataDir, store } = createStore();

  try {
    const target = store.createNote({ id: 'note-plain-target', title: 'Plain Wiki Target', content: 'target' });
    const source = store.createNote({
      title: 'Plain Source',
      content: 'See [[Plain Wiki Target]] and @paper-plain with #plainInline',
      tags: ['explicit-plain'],
    });

    assert.deepEqual(source.linkedNoteIds, [target.id]);
    assert.deepEqual(source.linkedPaperIds, ['paper-plain']);
    assert.deepEqual([...source.tags].sort(), ['explicit-plain', 'plainInline']);
    assert.equal(store.listBacklinks({ noteId: target.id }).length, 1);

    // 仅更新置顶标志时保留既有纯文本解析出的关联与标签。
    const pinned = store.updateNote({ id: source.id, patch: { isPinned: true } });
    assert.deepEqual(pinned.linkedNoteIds, [target.id]);
    assert.deepEqual(pinned.linkedPaperIds, ['paper-plain']);
    assert.deepEqual([...pinned.tags].sort(), ['explicit-plain', 'plainInline']);

    // 仅更新纯文本正文后，旧双链/论文引用/内联标签一并清除，手动元数据标签保留。
    const bodyOnly = store.updateNote({
      id: source.id,
      patch: { content: 'Updated plain body without any references' },
    });
    assert.deepEqual(bodyOnly.linkedNoteIds, []);
    assert.deepEqual(bodyOnly.linkedPaperIds, []);
    assert.deepEqual(bodyOnly.tags, ['explicit-plain']);
    assert.deepEqual(store.listBacklinks({ noteId: target.id }), []);

    // 显式传入 tags 与 linkedPaperIds 时应遵循显式入参并与新正文内联项合并。
    const explicitOverride = store.updateNote({
      id: source.id,
      patch: {
        content: 'Body with @paper-inline and #bodyTag',
        tags: ['override-meta'],
        linkedPaperIds: ['paper-explicit'],
      },
    });
    assert.deepEqual([...explicitOverride.tags].sort(), ['bodyTag', 'override-meta']);
    assert.deepEqual([...explicitOverride.linkedPaperIds].sort(), ['paper-explicit', 'paper-inline']);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
