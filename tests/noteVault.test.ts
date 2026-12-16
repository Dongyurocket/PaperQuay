import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteVault, decodeFrontmatter, encodeFrontmatter, sanitizeFileName, serializeNoteMarkdown } = require('../electron/backend/noteVault.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-test-'));
  const vaultDir = path.join(dir, 'vault');
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });
  // 最小 library store 替身：只需要 load/save settings。
  const library = { settings: { notesVaultDir: vaultDir }, papers: [] as any[] };
  const store = {
    load: () => library,
    save: async () => undefined,
  };
  const vault = createNoteVault({ noteStore, store } as any);
  return { dir, vaultDir, noteStore, vault, library };
}

test('frontmatter 编解码往返保真', () => {
  const fields = {
    id: 'note_1',
    type: 'standalone',
    tags: ['llm', 'agent'],
    anchors: [{ id: 'a1', pageIndex: 3, blockId: 'page-4-block-1' }],
    updatedAt: 1730000000000,
    folder: null,
  };
  const encoded = encodeFrontmatter(fields);
  const { fields: decoded, body } = decodeFrontmatter(`${encoded}\n\n正文内容\n`);
  assert.deepEqual(decoded.tags, ['llm', 'agent']);
  assert.deepEqual(decoded.anchors, fields.anchors);
  assert.equal(decoded.updatedAt, 1730000000000);
  assert.equal(decoded.folder, null);
  assert.equal(body.trim(), '正文内容');
});

test('同步导出笔记到 vault，frontmatter 带 id/anchors，目录跟随文件夹', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const folder = noteStore.createFolder({ name: '论文笔记' });
    const note = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'KV Cache',
      content: '键值缓存要点',
      tags: ['llm'],
      folderId: folder.id,
      anchors: [{ id: 'a1', paperId: 'p1', label: 'P3', excerpt: '原文', source: 'pdf', createdAt: 1 }],
    });

    const stats = await vault.syncNow();
    assert.equal(stats.exported, 1);
    assert.equal(stats.total, 1);

    const filePath = path.join(vaultDir, '论文笔记', 'KV Cache.md');
    assert.ok(existsSync(filePath), `expected ${filePath} to exist`);
    const { fields, body } = decodeFrontmatter(readFileSync(filePath, 'utf8'));
    assert.equal(fields.id, note.id);
    assert.equal(fields.folder, '论文笔记');
    assert.deepEqual(fields.tags, ['llm']);
    assert.deepEqual(fields.anchors, note.anchors);
    assert.ok(body.includes('键值缓存要点'));

    // 幂等：第二次同步没有变化
    const stats2 = await vault.syncNow();
    assert.equal(stats2.exported, 0);
    assert.equal(stats2.imported, 0);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('vault 侧编辑（mtime 更新）会导回 DB，且锚点不被覆盖', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const note = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '概念页',
      content: '旧内容',
      anchors: [{ id: 'a1', paperId: 'p1', label: 'P3', excerpt: '原文', source: 'pdf', createdAt: 1 }],
    });
    await vault.syncNow();

    const filePath = path.join(vaultDir, '概念页.md');
    const original = readFileSync(filePath, 'utf8');
    writeFileSync(filePath, original.replace('旧内容', '在 Obsidian 里改的新内容'));
    // 文件系统精度：强制把 mtime 推到未来，模拟外部编辑晚于 DB 更新。
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    const stats = await vault.syncNow();
    assert.equal(stats.updated, 1);

    const reloaded = noteStore.getNote({ id: note.id });
    assert.ok(reloaded.contentText.includes('在 Obsidian 里改的新内容'));
    // 锚点保真：导入不解析不改写 anchors
    assert.deepEqual(reloaded.anchors, note.anchors);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('vault 里无 id 的新文件导入为新笔记，目录结构映射为文件夹', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    await vault.syncNow(); // 建 vault 目录
    const nested = path.join(vaultDir, '研究', 'LLM');
    rmSync(nested, { recursive: true, force: true });
    require('node:fs').mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(nested, '外部新笔记.md'), '#tag1\n\n外部写的内容\n');

    const stats = await vault.syncNow();
    assert.equal(stats.created, 1);

    const notes = noteStore.listNotes({});
    assert.equal(notes.length, 1);
    assert.equal(notes[0].title, '外部新笔记');
    assert.ok(notes[0].contentText.includes('外部写的内容'));
    assert.deepEqual(notes[0].tags, ['tag1']);

    // 目录结构 → 文件夹树
    const folders = noteStore.listFolders();
    const llm = folders.find((f: any) => f.name === 'LLM');
    const parent = folders.find((f: any) => f.name === '研究');
    assert.ok(llm && parent);
    assert.equal(llm.parentId, parent.id);
    assert.equal(notes[0].folderId, llm.id);

    // 导入后文件获得 frontmatter（含 id），且不会被重复导入
    const synced = readFileSync(path.join(nested, '外部新笔记.md'), 'utf8');
    assert.ok(synced.includes(`id: ${notes[0].id}\n`));
    const stats2 = await vault.syncNow();
    assert.equal(stats2.created, 0);
    assert.equal(stats2.imported, 0);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('应用内删除笔记后，manifest 记录的文件在确认后清理；非受管文件不动', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const note = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '会删除',
      content: 'x',
    });
    await vault.syncNow();
    assert.ok(existsSync(path.join(vaultDir, '会删除.md')));

    // 用户自己的 Obsidian 文件（不在 manifest、也无 id）不应被删除
    writeFileSync(path.join(vaultDir, '我自己的文件.md'), '用户内容');

    noteStore.deleteNote({ id: note.id });
    // 单次删除 1/1 = 100%，超过 5% 熔断阈值：先暂缓，文件仍在。
    const pending = await vault.syncNow();
    assert.equal(pending.removed, 0);
    assert.equal(pending.removalConfirmationRequired, true);
    assert.equal(pending.pendingRemovals, 1);
    assert.ok(existsSync(path.join(vaultDir, '会删除.md')));

    const stats = await vault.syncNow({ confirmRemoval: true });
    assert.equal(stats.removed, 1);
    assert.equal(stats.removalConfirmationRequired, false);
    assert.ok(!existsSync(path.join(vaultDir, '会删除.md')));
    assert.ok(existsSync(path.join(vaultDir, '我自己的文件.md')));
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('501+ 既有 vault 文件首次导入后全部保留，不会因 500 条列表截断被删除', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    await vault.syncNow(); // 建 vault 目录
    const count = 520;
    for (let index = 0; index < count; index += 1) {
      const name = `外部笔记-${String(index).padStart(3, '0')}`;
      writeFileSync(path.join(vaultDir, `${name}.md`), `\n正文 ${index}\n`);
    }

    const stats = await vault.syncNow();
    assert.equal(stats.created, count);
    assert.equal(stats.removed, 0);
    assert.equal(stats.removalConfirmationRequired, false);

    const markdownFiles = readdirSync(vaultDir).filter((name) => name.endsWith('.md'));
    assert.equal(markdownFiles.length, count);
    // 窗口外（最早创建）的文件必须仍在，且每一篇的正文都完整保留。
    for (let index = 0; index < count; index += 1) {
      const fileName = `外部笔记-${String(index).padStart(3, '0')}.md`;
      assert.match(readFileSync(path.join(vaultDir, fileName), 'utf8'), new RegExp(`正文 ${index}`));
    }

    const second = await vault.syncNow();
    assert.equal(second.removed, 0);
    assert.equal(
      readdirSync(vaultDir).filter((name) => name.endsWith('.md')).length,
      count,
    );
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('501+ 数据库笔记全部导出，文件数量与笔记数一致', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const count = 520;
    const noteIds: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const note = noteStore.createNote({
        title: `数据库笔记-${String(index).padStart(3, '0')}`,
        content: `内容 ${index}`,
      });
      noteIds.push(note.id);
    }

    const stats = await vault.syncNow();
    assert.equal(stats.exported, count);
    assert.equal(stats.total, count);
    assert.equal(stats.removed, 0);
    assert.equal(
      readdirSync(vaultDir).filter((name) => name.endsWith('.md')).length,
      count,
    );

    // 编辑窗口外的旧笔记（自己仍应在结果里，而不是被挤出后当作已删除）。
    noteStore.updateNote({
      id: noteIds[0],
      patch: { content: '窗口外编辑', contentText: '窗口外编辑' },
    });

    const second = await vault.syncNow();
    assert.equal(second.exported, 1);
    assert.equal(second.removed, 0);
    assert.equal(
      readdirSync(vaultDir).filter((name) => name.endsWith('.md')).length,
      count,
    );
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('未配置 vault 目录时报错；文件名清洗保留中文', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-test-'));
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });
  try {
    const vault = createNoteVault({
      noteStore,
      store: { load: () => ({ settings: {} }), save: async () => undefined },
    } as any);
    assert.throws(() => vault.syncNow(), { message: /^NOTE_VAULT_DIR_NOT_CONFIGURED:.*未配置/ });
    assert.equal(sanitizeFileName('a/b:c*d?'), 'a b c d');
    assert.equal(sanitizeFileName('注意力机制: 综述'), '注意力机制 综述');
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('serializeNoteMarkdown：paperReference 渲染为 [n] 且同文献同号，文末附 GB/T 列表，锚点链接保 ID', () => {
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Transformer 出自' },
            { type: 'paperReference', attrs: { paperId: 'p1', label: 'Attention' } },
            { type: 'text', text: '，BERT 见' },
            { type: 'paperReference', attrs: { paperId: 'p2', label: 'BERT' } },
            { type: 'text', text: '，再次引用' },
            { type: 'paperReference', attrs: { paperId: 'p1', label: 'Attention' } },
            { type: 'text', text: '。' },
          ],
        },
        {
          type: 'noteAnchorBlock',
          attrs: { anchorId: 'anchor-9', label: 'P3 摘录' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '快照内容' }] }],
        },
      ],
    },
  };
  const papersById = new Map([
    ['p1', {
      id: 'p1',
      title: 'Attention Is All You Need',
      authors: [{ name: 'Ashish Vaswani' }, { name: 'Noam Shazeer' }],
      year: '2017',
      publication: 'NeurIPS',
      volume: '30',
      itemType: 'conferencePaper',
    }],
    ['p2', { id: 'p2', title: 'BERT', authors: [{ name: 'Jacob Devlin' }], year: '2019', publication: 'NAACL' }],
  ]);
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /出自\[1\]/);
  assert.match(markdown, /BERT 见\[2\]/);
  assert.match(markdown, /再次引用\[1\]/);
  assert.match(markdown, /\[P3 摘录\]\(paperquay:\/\/anchor\/anchor-9\)/);
  assert.match(markdown, /## 参考文献/);
  assert.match(markdown, /1\. Ashish Vaswani, Noam Shazeer\. Attention Is All You Need\[C\]\. NeurIPS, 2017, 30\./);
  assert.match(markdown, /2\. Jacob Devlin\. BERT\[J\]\. NAACL, 2019\./);
});

test('serializeNoteMarkdown：识别并剔除英文 References 小节，规范列表只出现一次', () => {
  const papersById = new Map([
    ['p1', {
      id: 'p1',
      title: 'Attention Is All You Need',
      authors: [{ name: 'Ashish Vaswani' }],
      year: '2017',
      publication: 'NeurIPS',
      itemType: 'conferencePaper',
    }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Transformer ' },
            { type: 'paperReference', attrs: { paperId: 'p1', label: 'Attention' } },
          ],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'References' }] },
        {
          type: 'orderedList',
          attrs: { start: 1 },
          content: [{
            type: 'listItem',
            content: [{
              type: 'paragraph',
              content: [{ type: 'text', text: '1. Ashish Vaswani. Attention Is All You Need[C]. NeurIPS, 2017.' }],
            }],
          }],
        },
      ],
    },
  };

  const markdown = serializeNoteMarkdown(note, papersById);
  assert.equal((markdown.match(/## (?:参考文献|References)/g) ?? []).length, 1);
  assert.match(markdown, /## References/);
  assert.equal(markdown.includes('## 参考文献'), false);
  assert.equal((markdown.match(/Ashish Vaswani\. Attention Is All You Need/g) ?? []).length, 1, '规范列表只保留一份');

  // 回导后再导出保持幂等：解析器把 [1] 映射回 paperReference，旧列表被剔除后重建。
  const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');
  const reparsed = parseMarkdownToTiptap(markdown, { papers: [...papersById.values()] });
  const again = serializeNoteMarkdown({ contentJson: reparsed }, papersById);
  assert.equal(again, markdown);
});

test('serializeNoteMarkdown：识别中文参考文献小节，重复导出不增长', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '参考文献' }] },
        {
          type: 'bulletList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '1. Author. Known Paper[J]. Journal, 2024.' }] }],
          }],
        },
      ],
    },
  };
  const first = serializeNoteMarkdown(note, papersById);
  assert.equal((first.match(/## 参考文献/g) ?? []).length, 1);
  assert.equal((first.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1, '规范列表只保留一份');

  const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');
  const reparsed = parseMarkdownToTiptap(first, { papers: [...papersById.values()] });
  const second = serializeNoteMarkdown({ contentJson: reparsed }, papersById);
  assert.equal(second, first);
});

test('serializeNoteMarkdown：无 paperReference 时保留用户手写的参考文献列表', () => {
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '正文没有内联引用。' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '参考文献' }] },
        {
          type: 'bulletList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '- 手写条目 A' }] }],
          }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, new Map());
  assert.match(markdown, /正文没有内联引用/);
  assert.match(markdown, /## 参考文献/);
  assert.match(markdown, /手写条目 A/);
});

test('Vault Markdown 图片导出后可重建 src、alt 与 title', () => {
  const imageNote = {
    contentJson: {
      type: 'doc',
      content: [{ type: 'image', attrs: {
        src: 'data:image/png;base64,AAAA', alt: '论文结构图', title: 'Figure 1',
      } }],
    },
  };
  const markdown = serializeNoteMarkdown(imageNote, new Map());
  assert.equal(markdown, '![论文结构图](data:image/png;base64,AAAA "Figure 1")');
  const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');
  const result = parseMarkdownToTiptap(markdown);
  assert.deepEqual(result.content[0].attrs, imageNote.contentJson.content[0].attrs);
});

test('serializeNoteMarkdown：中英两份列表并存时只保留一份', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'References' }] },
        {
          type: 'orderedList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '1. Author. Known Paper[J]. Journal, 2024.' }] }],
          }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '参考文献' }] },
        {
          type: 'orderedList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '1. Author. Known Paper[J]. Journal, 2024.' }] }],
          }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.equal((markdown.match(/## (?:参考文献|References)/g) ?? []).length, 1);
  assert.match(markdown, /## References/, '沿用笔记原有（首个）列表语言');
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1, '规范列表只保留一份');
});

test('serializeNoteMarkdown：代码围栏内的 References 标题不会被删除', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'markdown' },
          content: [{ type: 'text', text: '## References\n1. example entry inside code' }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /1\. example entry inside code/, 'fenced code content must be preserved');
  assert.match(markdown, /## 参考文献/);
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1);
});

test('serializeNoteMarkdown：内层三反引号不会提前关闭四反引号围栏，代码内容完整保留', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'markdown' },
          content: [{ type: 'text', text: '````markdown\n```js\n## References\n1. inside nested fence\n```\n````' }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /```js/);
  assert.match(markdown, /1\. inside nested fence/);
  assert.match(markdown, /## References/);
  assert.match(markdown, /## 参考文献/);
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1);
});

test('serializeNoteMarkdown：列表项内的代码块不会被当成参考文献列表删除', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        {
          type: 'bulletList',
          content: [{
            type: 'listItem',
            content: [{
              type: 'codeBlock',
              attrs: { language: 'js' },
              content: [{ type: 'text', text: '## References\n1. inside code' }],
            }],
          }],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'after the list' }] },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /1\. inside code/);
  assert.match(markdown, /after the list/);
  assert.match(markdown, /## 参考文献/);
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1);
});

test('serializeNoteMarkdown：参考文献列表后的另一份无序列表不会被吞掉', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'References' }] },
        {
          type: 'orderedList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Author. Known Paper[J]. Journal, 2024.' }] }],
          }],
        },
        {
          type: 'bulletList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'TODO unrelated' }] }],
          }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /TODO unrelated/, 'a separate list after the bibliography must survive');
  assert.match(markdown, /## References/);
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1);
});

test('serializeNoteMarkdown：列表项的多行续行作为同一条目整体剔除，不留下孤行', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '参考文献' }] },
        {
          type: 'orderedList',
          content: [{
            type: 'listItem',
            content: [{
              type: 'paragraph',
              content: [{ type: 'text', text: '1. Author. Known Paper[J]. Journal, 2024.\ncontinuation line' }],
            }],
          }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.equal(markdown.includes('continuation line'), false);
  assert.match(markdown, /## 参考文献/);
  assert.equal((markdown.match(/Author\. Known Paper\[J\]/g) ?? []).length, 1);
});

test('serializeNoteMarkdown：References 标题后是正文时保留正文且不追加第二份列表', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'References' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'My handwritten note about references.' }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.match(markdown, /My handwritten note about references\./);
  assert.equal((markdown.match(/## (?:参考文献|References)/g) ?? []).length, 1);
  assert.equal(markdown.includes('Author. Known Paper[J]'), false);
});

test('serializeNoteMarkdown：带行内强调的参考文献标题也能识别', () => {
  const papersById = new Map([
    ['p1', { id: 'p1', title: 'Known Paper', authors: [{ name: 'Author' }], year: '2024', publication: 'Journal' }],
  ]);
  const note = {
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } }],
        },
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: '参考文献', marks: [{ type: 'bold' }] }],
        },
        {
          type: 'orderedList',
          content: [{
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '1. 旧条目' }] }],
          }],
        },
      ],
    },
  };
  const markdown = serializeNoteMarkdown(note, papersById);
  assert.equal((markdown.match(/## (?:\*\*)?参考文献/g) ?? []).length, 1, 'marked heading must be replaced, not duplicated');
  assert.equal(markdown.includes('旧条目'), false);
  assert.match(markdown, /Author\. Known Paper\[J\]/);
});

test('serializeNoteMarkdown：保留行内和块级公式的 LaTeX', () => {
  const markdown = serializeNoteMarkdown({
    contentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '能量关系 ' },
            { type: 'inlineMath', attrs: { latex: 'E=mc^2' } },
          ],
        },
        { type: 'blockMath', attrs: { latex: '\\frac{a}{b} = c\\tag{1}' } },
      ],
    },
  }, new Map());

  assert.match(markdown, /能量关系 \$E=mc\^2\$/);
  assert.match(markdown, /\$\$\n\\frac\{a\}\{b\} = c\\tag\{1\}\n\$\$/);
});

test('serializeNoteMarkdown：无 contentJson 时退化为纯文本', () => {
  assert.equal(serializeNoteMarkdown({ contentText: '纯文本内容' }, new Map()), '纯文本内容');
  assert.equal(serializeNoteMarkdown({ content: '兜底字段' }, new Map()), '兜底字段');
});

test('vault 往返保留标题、列表、双链、标签、锚点和文献引用', async () => {
  const { dir, vaultDir, noteStore, vault, library } = setup();
  try {
    library.papers.push({
      id: 'p1',
      title: 'Known Paper',
      authors: [{ name: 'Author' }],
      year: '2024',
      publication: 'Journal',
    });
    const note = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '往返',
      contentJson: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: '正文 ' },
              { type: 'paperReference', attrs: { paperId: 'p1', label: 'Known Paper' } },
              { type: 'text', text: ' ' },
              { type: 'noteAnchorLink', attrs: { anchorId: 'a1', label: 'P3' } },
              { type: 'text', text: ' ' },
              { type: 'wikiLink', attrs: { id: 'note-target', label: '双链' } },
              { type: 'text', text: ' ' },
              { type: 'hashTag', attrs: { tag: '标签' } },
            ],
          },
          {
            type: 'bulletList',
            content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '列表项' }] }] }],
          },
        ],
      },
      content: '',
      anchors: [{ id: 'a1', paperId: 'p1', label: 'P3', excerpt: '摘录', source: 'pdf', createdAt: 1 }],
    });
    await vault.syncNow();
    const filePath = path.join(vaultDir, '往返.md');
    const original = readFileSync(filePath, 'utf8');
    writeFileSync(filePath, original.replace('标题', '修改后的标题'));
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    assert.equal((await vault.syncNow()).updated, 1);
    const reloaded = noteStore.getNote({ id: note.id });
    assert.equal(reloaded.contentJson.content[0].type, 'heading');
    assert.equal(reloaded.contentJson.content[1].content.find((n: any) => n.type === 'noteAnchorLink').attrs.anchorId, 'a1');
    assert.equal(reloaded.contentJson.content[1].content.find((n: any) => n.type === 'paperReference').attrs.paperId, 'p1');
    assert.ok(reloaded.contentJson.content[1].content.some((n: any) => n.type === 'wikiLink' && n.attrs.label === '双链'));
    assert.ok(reloaded.contentJson.content[1].content.some((n: any) => n.type === 'hashTag' && n.attrs.tag === '标签'));
    const exported = readFileSync(filePath, 'utf8');
    assert.match(exported, /\[1\]/);
    assert.match(exported, /paperquay:\/\/anchor\/a1/);
    assert.match(exported, /\[\[双链\]\]/);
    assert.match(exported, /#标签/);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('vault 导出按 noteId 跟随改名，回导后仍恢复双链关系', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const target = noteStore.createNote({ title: '旧标题', content: '' });
    const source = noteStore.createNote({
      title: '引用方',
      content: '',
      contentText: '[[旧标题]]',
      contentJson: {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [{ type: 'wikiLink', attrs: { noteId: target.id, id: target.id, label: '旧标题' } }],
        }],
      },
    });
    await vault.syncNow();

    noteStore.updateNote({ id: target.id, patch: { title: '新标题' } });
    await vault.syncNow();
    const sourcePath = path.join(vaultDir, '引用方.md');
    assert.match(readFileSync(sourcePath, 'utf8'), /\[\[新标题\]\]/);

    const sourceText = readFileSync(sourcePath, 'utf8');
    writeFileSync(sourcePath, sourceText.replace('[[新标题]]', '[[新标题]]\n\n补充说明'));
    const future = new Date(Date.now() + 60_000);
    utimesSync(sourcePath, future, future);
    assert.equal((await vault.syncNow()).updated, 1);
    assert.deepEqual(noteStore.getNote({ id: source.id }).linkedNoteIds, [target.id]);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('vault 双侧修改生成剥离 id 的冲突副本、收敛原文件且连续同步 3 次不翻倍', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const note = noteStore.createNote({ title: '冲突', content: '初始' });
    await vault.syncNow();
    const filePath = path.join(vaultDir, '冲突.md');
    const exported = readFileSync(filePath, 'utf8');
    writeFileSync(filePath, exported.replace('初始', '文件侧修改'));
    noteStore.updateNote({ id: note.id, patch: { content: '应用侧修改', contentText: '应用侧修改' } });

    const stats1 = await vault.syncNow();
    assert.equal(stats1.conflicts, 1);
    assert.equal(noteStore.getNote({ id: note.id }).contentText, '应用侧修改');
    const conflictFiles1 = readdirSync(vaultDir).filter((name) => name.startsWith('冲突--conflict-') && name.endsWith('.md'));
    assert.equal(conflictFiles1.length, 1);
    const conflictRaw = readFileSync(path.join(vaultDir, conflictFiles1[0]), 'utf8');
    const conflictParsed = decodeFrontmatter(conflictRaw);
    assert.equal(conflictParsed.fields.id, undefined, '冲突副本必须剥离原 id');
    assert.equal(conflictParsed.fields.conflictOf, note.id);
    assert.match(conflictParsed.body, /文件侧修改/);
    assert.match(readFileSync(filePath, 'utf8'), /应用侧修改/);

    // 连续再同步 2 次（共 3 次）：不得再次产生冲突副本或导入冲突副本为新笔记。
    const stats2 = await vault.syncNow();
    const stats3 = await vault.syncNow();
    assert.equal(stats2.conflicts, 0);
    assert.equal(stats3.conflicts, 0);
    assert.equal(stats2.created, 0);
    assert.equal(stats3.created, 0);
    const conflictFilesAfter = readdirSync(vaultDir).filter((name) => name.startsWith('冲突--conflict-') && name.endsWith('.md'));
    assert.equal(conflictFilesAfter.length, 1);
    assert.equal(noteStore.listAllNotes({ includeDeleted: false }).length, 1);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('vault 仅文件侧修改导入，旧 manifest 字符串格式仍兼容，DB 侧修改正常导出', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const note = noteStore.createNote({ title: '时钟', content: '初始' });
    await vault.syncNow();
    const filePath = path.join(vaultDir, '时钟.md');
    const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.files = { [note.id]: manifest.files[note.id] };
    delete manifest.metadata;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(filePath, readFileSync(filePath, 'utf8').replace('初始', '文件改'));
    const imported = await vault.syncNow();
    assert.equal(imported.updated, 1);
    assert.equal(noteStore.getNote({ id: note.id }).contentText, '文件改');

    noteStore.updateNote({
      id: note.id,
      patch: {
        content: 'DB 改',
        contentText: 'DB 改',
        contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'DB 改' }] }] },
      },
    });
    const exported = await vault.syncNow();
    assert.equal(exported.exported, 1);
    assert.match(readFileSync(filePath, 'utf8'), /DB 改/);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('大 vault 同步让出主线程：心跳在扫描期间运行，结果与旧行为一致', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    await vault.syncNow(); // 建 vault 目录
    const count = 400;
    for (let index = 0; index < count; index += 1) {
      const name = `批量笔记-${String(index).padStart(3, '0')}`;
      writeFileSync(path.join(vaultDir, `${name}.md`), `#批量\n\n正文 ${index}\n`);
    }

    let ticks = 0;
    heartbeat = setInterval(() => { ticks += 1; }, 2);
    const pending = vault.syncNow();
    // 大 vault 走异步驱动：先返回 Promise，主线程才有机会跑心跳。
    assert.equal(typeof (pending as any).then, 'function');
    const stats = await pending;
    clearInterval(heartbeat);
    heartbeat = undefined;

    assert.equal(stats.created, count);
    assert.equal(stats.imported, count);
    assert.equal(stats.exported, count);
    assert.equal(stats.removed, 0);
    assert.equal(stats.removalConfirmationRequired, false);
    assert.ok(ticks > 0, `expected the event loop to tick during sync, got ${ticks}`);

    const markdownFiles = readdirSync(vaultDir).filter((name) => name.endsWith('.md'));
    assert.equal(markdownFiles.length, count);
    for (let index = 0; index < count; index += 1) {
      const fileName = `批量笔记-${String(index).padStart(3, '0')}.md`;
      const text = readFileSync(path.join(vaultDir, fileName), 'utf8');
      assert.match(text, new RegExp(`正文 ${index}`));
      assert.match(text, /^---\nid: /);
    }

    // 第二次同步幂等：没有新增、没有清理。
    const second = await vault.syncNow();
    assert.equal(second.created, 0);
    assert.equal(second.imported, 0);
    assert.equal(second.removed, 0);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    noteStore.close();
    cleanupDir(dir);
  }
});

test(
  'perf: 1000 文件扫描的最大事件循环停顿与总时长',
  { skip: process.env.PAPERQUAY_PERF !== '1' },
  async () => {
    const { dir, vaultDir, noteStore, vault } = setup();
    try {
      await vault.syncNow();
      const count = 1000;
      for (let index = 0; index < count; index += 1) {
        const name = `性能笔记-${String(index).padStart(4, '0')}`;
        writeFileSync(path.join(vaultDir, `${name}.md`), `#性能\n\n正文 ${index}\n`);
      }

      const monitor = monitorEventLoopDelay({ resolution: 1 });
      monitor.enable();
      const started = performance.now();
      const stats = await vault.syncNow();
      const totalMs = performance.now() - started;
      monitor.disable();
      const maxStallMs = monitor.max / 1e6;

      assert.equal(stats.created, count);
      assert.equal(readdirSync(vaultDir).filter((name) => name.endsWith('.md')).length, count);
      // 记录测量值，便于发布说明引用（不伪造目标）。
      console.log(
        `[noteVault perf] files=${count} total=${totalMs.toFixed(1)}ms ` +
        `maxEventLoopDelay=${maxStallMs.toFixed(2)}ms`,
      );
      assert.ok(
        Number.isFinite(maxStallMs),
        `expected a measured event-loop delay, got ${maxStallMs}`,
      );
    } finally {
      noteStore.close();
      cleanupDir(dir);
    }
  },
);

test('MCP note writes export to the vault and vault edits import back', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const created = service.createNote({ title: 'MCP 同步笔记', content: '由 MCP 写入' });

    const exported = await vault.syncNow();
    assert.equal(exported.exported, 1);
    const filePath = path.join(vaultDir, 'MCP 同步笔记.md');
    assert.ok(existsSync(filePath));

    writeFileSync(filePath, readFileSync(filePath, 'utf8').replace('由 MCP 写入', '在 Vault 中编辑'));
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    const imported = await vault.syncNow();
    assert.equal(imported.updated, 1);
    assert.match(noteStore.getNote({ id: created.noteId }).contentText, /在 Vault 中编辑/);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('A2: 未授权 Vault 目录被 notes_vault_update_settings 与 syncNow 拒绝', async () => {
  const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
  const { createNoteCommands } = require('../electron/backend/noteCommands.cjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-auth-'));
  const outsideVault = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-unapproved-'));
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });
  const library = { settings: { notesVaultDir: '' }, papers: [] as any[] };
  const store = {
    load: () => library,
    loadSettings: () => library.settings,
    saveSettings: async (settings: any) => {
      library.settings = { ...settings };
    },
  };
  const pathPolicy = createPathPolicy({
    appPaths: {
      dataDir: dir,
      configPath: path.join(dir, '.settings', 'paperquay.config.json'),
      mineruCacheDir: path.join(dir, '.mineru-cache'),
      remotePdfDownloadDir: path.join(dir, '.downloads', 'pdfs'),
    },
    store,
    approvedReadPaths: new Set(),
    approvedWritePaths: new Set(),
  });
  const vault = createNoteVault({ noteStore, store, pathPolicy } as any);
  const commands = createNoteCommands({ noteStore, noteVault: vault, store, pathPolicy } as any);

  try {
    await assert.rejects(
      () => commands.notes_vault_update_settings({ settings: { dir: outsideVault } }),
      { message: /^NOTE_VAULT_UNAUTHORIZED:.*未经授权/ },
    );
    await assert.rejects(
      () => vault.updateSettings({ dir: outsideVault }),
      { message: /^NOTE_VAULT_UNAUTHORIZED:.*未经授权/ },
    );
    // 借 .pdf 后缀目录企图绕过附件同目录写例外也必须被拒绝。
    const knownDir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-known-'));
    try {
      pathPolicy.approveReadPath(path.join(knownDir, 'paper.pdf'));
      await assert.rejects(
        () => commands.notes_vault_update_settings({ settings: { dir: path.join(knownDir, 'evil.pdf') } }),
        { message: /^NOTE_VAULT_UNAUTHORIZED:.*未经授权/ },
      );
    } finally {
      cleanupDir(knownDir);
    }
    // UNC 等不安全路径必须返回 NOTE_VAULT_DIR_UNSAFE 前缀。
    await assert.rejects(
      () => commands.notes_vault_update_settings({ settings: { dir: '\\\\server\\share\\vault' } }),
      { message: /^NOTE_VAULT_DIR_UNSAFE:/ },
    );
    await assert.rejects(
      () => vault.updateSettings({ dir: '\\\\server\\share\\vault' }),
      { message: /^NOTE_VAULT_DIR_UNSAFE:/ },
    );
    assert.equal(library.settings.notesVaultDir, '');

    // 模拟升级场景：旧版库里已存有 notesVaultDir，但没有 .paperquay-approved-roots.json 授权记录。
    library.settings.notesVaultDir = outsideVault;
    assert.throws(
      () => vault.syncNow(),
      { message: /^NOTE_VAULT_UNAUTHORIZED:.*未经授权/ },
    );
    await assert.rejects(
      () => commands.notes_vault_sync_now(),
      { message: /^NOTE_VAULT_UNAUTHORIZED:.*未经授权/ },
    );

    pathPolicy.approveWritePath(outsideVault);
    const saved = await commands.notes_vault_update_settings({ settings: { dir: outsideVault } });
    assert.equal(saved.dir, outsideVault);
    const stats = await vault.syncNow();
    assert.equal(stats.cancelled, false);
  } finally {
    noteStore.close();
    cleanupDir(dir);
    cleanupDir(outsideVault);
  }
});

test('A2: 清单含路径穿越条目 ../../outside.md 时被拦截且外部文件完好', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  const outsideFile = path.join(dir, 'outside-victim.md');
  writeFileSync(outsideFile, 'DO NOT DELETE', 'utf8');
  try {
    const note = noteStore.createNote({ title: '正常笔记', content: '内容' });
    await vault.syncNow();

    const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    // 1. 阶段 3 删除清理注入路径穿越。
    manifest.files['ghost-deleted-note'] = '../outside-victim.md';
    // 2. 阶段 2 重命名清理注入路径穿越。
    manifest.files[note.id] = '../outside-victim.md';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    noteStore.updateNote({ id: note.id, patch: { title: '重命名后笔记' } });
    await vault.syncNow({ confirmRemoval: true });

    assert.equal(existsSync(outsideFile), true, '外部文件绝不可被 manifest 路径穿越删除');
    assert.equal(readFileSync(outsideFile, 'utf8'), 'DO NOT DELETE');
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('A2: 后台同步执行中途并发触发手动 syncNow 严格串行化且不产生重复笔记', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    await vault.syncNow();
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(path.join(vaultDir, `外部新建-${String(i).padStart(2, '0')}.md`), `正文 ${i}\n`, 'utf8');
    }

    const bgPromise = vault.syncNow({ background: true });
    // 推进若干事件循环切片，确保后台同步真正进入 Stage 1 并已导入部分无 id 文件后再触发手动同步。
    for (let tick = 0; tick < 5; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const manualPromise = vault.syncNow();
    const [bgStats, manualStats] = await Promise.all([bgPromise, manualPromise]);

    assert.equal(bgStats.cancelled, false);
    assert.equal(manualStats.cancelled, false);
    assert.equal(bgStats.created + manualStats.created, 40);
    assert.equal(noteStore.listAllNotes({ includeDeleted: false }).length, 40);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('A2: 阶段 1 扫描与阶段 2 导出均拒绝通过 junction/符号链接逃逸 vaultDir', async (t) => {
  const { dir, vaultDir, noteStore, vault } = setup();
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-outside-'));
  const outsideSecret = path.join(outsideDir, '逃逸目标.md');
  writeFileSync(outsideSecret, 'OUTSIDE_INTACT', 'utf8');
  try {
    mkdirSync(vaultDir, { recursive: true });
    const linkDir = path.join(vaultDir, '链接目录');
    try {
      symlinkSync(outsideDir, linkDir, 'junction');
    } catch (error: any) {
      t.skip(`junction unavailable: ${error?.message ?? error}`);
      return;
    }

    // 在应用内创建同名文件夹及同名笔记，尝试让 Stage 2 写入链接目录/逃逸目标.md。
    const folder = noteStore.createFolder({ name: '链接目录' });
    noteStore.createNote({ title: '逃逸目标', content: 'OVERWRITE_ATTEMPT', folderId: folder.id });

    await vault.syncNow();

    // 外部文件既不得被导入为笔记，也不得被 Stage 2 覆盖。
    assert.equal(readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_INTACT');
    assert.equal(noteStore.listAllNotes({ includeDeleted: false }).length, 1);
  } finally {
    noteStore.close();
    cleanupDir(dir);
    cleanupDir(outsideDir);
  }
});

test('N2: 缺失 .paperquay-vault.json 时旧 .md 文件不会静默覆盖更新的 SQLite 笔记，并发冲突转冲突副本', async () => {
  const { dir, vaultDir, noteStore, vault, library } = setup();
  try {
    const note = noteStore.createNote({ title: '清单缺失保护', content: '版本 1' });
    await vault.syncNow();

    const filePath = path.join(vaultDir, '清单缺失保护.md');
    const oldMarkdown = readFileSync(filePath, 'utf8');
    // 推进 SQLite 笔记到更新内容，然后删除 manifest 并把旧 .md 的 mtime 设得早于 DB。
    const updatedInDb = noteStore.updateNote({
      id: note.id,
      patch: {
        content: '数据库最新内容',
        contentText: '数据库最新内容',
        contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '数据库最新内容' }] }] },
      },
    });
    rmSync(path.join(vaultDir, '.paperquay-vault.json'), { force: true });
    writeFileSync(filePath, oldMarkdown.replace('版本 1', '旧文件遗留内容'), 'utf8');
    const olderTime = new Date(Number(updatedInDb.updatedAt) - 60_000);
    utimesSync(filePath, olderTime, olderTime);

    const stats = await vault.syncNow();
    assert.equal(stats.conflicts, 1);
    assert.equal(stats.updated, 0);
    assert.equal(noteStore.getNote({ id: note.id }).contentText, '数据库最新内容');
    const conflictFiles = readdirSync(vaultDir).filter((name) => name.includes('--conflict-') && name.endsWith('.md'));
    assert.equal(conflictFiles.length, 1);

    // 并发 NOTE_CONFLICT 保护：模拟 updateNote 期间另一进程抢先写入导致 expectedUpdatedAt 失配。
    const freshRaw = readFileSync(filePath, 'utf8');
    writeFileSync(filePath, freshRaw.replace('数据库最新内容', 'Obsidian 新修改'), 'utf8');
    const future = new Date(Date.now() + 60_000);
    utimesSync(filePath, future, future);

    const originalUpdate = noteStore.updateNote.bind(noteStore);
    const conflictNoteStore = Object.assign(Object.create(noteStore), {
      updateNote(args: any) {
        assert.ok(args.expectedUpdatedAt, 'Vault updateNote 必须携带 expectedUpdatedAt 乐观锁');
        const err: any = new Error('NOTE_CONFLICT');
        err.code = 'NOTE_CONFLICT';
        throw err;
      },
    });
    const conflictVault = createNoteVault({
      noteStore: conflictNoteStore,
      store: { load: () => library, save: async () => undefined },
    } as any);
    const conflictStats = await conflictVault.syncNow();
    assert.equal(conflictStats.conflicts, 1);
    assert.equal(conflictStats.updated, 0);
    assert.equal(noteStore.getNote({ id: note.id }).contentText, '数据库最新内容');
    assert.equal(typeof originalUpdate, 'function');
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('N3: GFM 表格与 noteAnchorBlock 双向同步保真；Obsidian 删除锚点时拒绝覆盖 DB 并产出冲突副本', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    const anchor = {
      id: 'anc-vault-1',
      paperId: 'paper-1',
      label: 'P5',
      sourceTitle: 'Rotor Aero',
      excerpt: 'Measured hover FM = 0.78',
      source: 'blocks',
      pageIndex: 4,
      createdAt: 1,
    };
    const note = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '表格与锚点',
      anchors: [anchor],
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'table',
            content: [
              {
                type: 'tableRow',
                content: [
                  { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '指标' }] }] },
                  { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '数值 | 备注' }] }] },
                ],
              },
              {
                type: 'tableRow',
                content: [
                  { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'FM' }] }] },
                  { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '0.78' }] }] },
                ],
              },
            ],
          },
          {
            type: 'noteAnchorBlock',
            attrs: { anchorId: anchor.id, label: 'P5', sourceTitle: 'Rotor Aero', excerpt: anchor.excerpt },
          },
          { type: 'paragraph', content: [{ type: 'text', text: '初始分析' }] },
        ],
      },
    });

    await vault.syncNow();
    const filePath = path.join(vaultDir, '表格与锚点.md');
    const exported = readFileSync(filePath, 'utf8');
    assert.match(exported, /\| 指标 \| 数值 \\\| 备注 \|/);
    assert.match(exported, /\| --- \| --- \|/);
    assert.match(exported, /\| FM \| 0\.78 \|/);
    assert.match(exported, /> 📎 \[P5\]\(paperquay:\/\/anchor\/anc-vault-1\)/);

    // 1. 保留表格与锚点，仅在 Obsidian 补充正文 → 完整导回且保持 table 与 noteAnchorBlock 结构。
    writeFileSync(filePath, exported.replace('初始分析', '补充分析'), 'utf8');
    const t1 = new Date(Date.now() + 60_000);
    utimesSync(filePath, t1, t1);
    const synced1 = await vault.syncNow();
    assert.equal(synced1.updated, 1);
    assert.equal(synced1.conflicts, 0);
    const reloaded1 = noteStore.getNote({ id: note.id });
    assert.deepEqual(
      reloaded1.contentJson.content.map((node: any) => node.type),
      ['table', 'noteAnchorBlock', 'paragraph'],
    );
    assert.equal(reloaded1.contentJson.content[1].attrs.anchorId, 'anc-vault-1');

    // 2. 在 Obsidian 删除锚点块 → 拒绝覆盖 DB，生成带 missingAnchorIds 的冲突副本。
    const exported2 = readFileSync(filePath, 'utf8');
    const withoutAnchor = exported2.replace(/^> 📎 \[P5\]\(paperquay:\/\/anchor\/anc-vault-1\)\r?\n?/m, '');
    writeFileSync(filePath, `${withoutAnchor}\n试图删掉锚点\n`, 'utf8');
    const t2 = new Date(Date.now() + 120_000);
    utimesSync(filePath, t2, t2);
    const synced2 = await vault.syncNow();
    assert.equal(synced2.updated, 0);
    assert.equal(synced2.conflicts, 1);
    const reloaded2 = noteStore.getNote({ id: note.id });
    assert.equal(reloaded2.contentJson.content.some((node: any) => node.type === 'noteAnchorBlock'), true);
    const conflictFile = readdirSync(vaultDir).find((name) => name.includes('--conflict-') && name.endsWith('.md'));
    assert.ok(conflictFile);
    const parsedConflict = decodeFrontmatter(readFileSync(path.join(vaultDir, conflictFile!), 'utf8'));
    assert.deepEqual(parsedConflict.fields.missingAnchorIds, ['anc-vault-1']);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('N4: 非法 pageKind 与 Stage 1 中途 cancelAutoSync 连续同步 3 次绝不重复建笔记', async () => {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    await vault.syncNow();
    // 场景 A：3 个无 id 文件，其中第 2 个含非 PaperQuay 枚举的 pageKind: custom-obsidian。
    writeFileSync(path.join(vaultDir, '笔记-A.md'), '内容 A\n', 'utf8');
    writeFileSync(path.join(vaultDir, '笔记-B.md'), '---\npageKind: custom-obsidian\n---\n\n内容 B\n', 'utf8');
    writeFileSync(path.join(vaultDir, '笔记-C.md'), '内容 C\n', 'utf8');

    const r1 = await vault.syncNow();
    const r2 = await vault.syncNow();
    const r3 = await vault.syncNow();
    assert.equal(r1.created, 3);
    assert.equal(r2.created, 0);
    assert.equal(r3.created, 0);
    const afterA = noteStore.listAllNotes({ includeDeleted: false });
    assert.equal(afterA.length, 3);
    const noteB = afterA.find((item: any) => item.title === '笔记-B');
    assert.ok(noteB);
    assert.equal(noteB.pageKind, null, '外部非枚举 pageKind 应安全降级为 null');

    // 场景 B：再放入 30 个无 id 文件，后台同步中途调用 cancelAutoSync()，再连续同步 2 次仍严格为 33 条（零重复）。
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(path.join(vaultDir, `中断恢复-${String(i).padStart(2, '0')}.md`), `正文 ${i}\n`, 'utf8');
    }
    const pending = vault.syncNow({ background: true });
    for (let tick = 0; tick < 3; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    vault.cancelAutoSync();
    await pending;

    await vault.syncNow();
    await vault.syncNow();
    assert.equal(noteStore.listAllNotes({ includeDeleted: false }).length, 33);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});
