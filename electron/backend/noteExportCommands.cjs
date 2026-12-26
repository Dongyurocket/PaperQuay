'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { getElectronModule } = require('../shared/electronRuntime.cjs');
const { fileURLToPath } = require('node:url');
const { sanitizeFileName, serializeNoteMarkdown } = require('./noteVault.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');
const { formatCitations } = require('../../src/shared/citationFormat.cjs');
const { extractPaperRefsFromJsonContent } = require('./noteStore.cjs');
const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');
const { parseMarkdownToTiptap } = require('../../src/shared/markdownToTiptap.cjs');

function safeName(title) {
  const name = sanitizeFileName(title).replace(/[. ]+$/, '') || 'untitled';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? `_${name}` : name;
}

function escapeHtml(text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

const tags = new Map(Object.entries({
  paragraph: 'p', bulletList: 'ul', taskList: 'ul', orderedList: 'ol', listItem: 'li',
  taskItem: 'li', blockquote: 'blockquote', codeBlock: 'pre', table: 'table',
  tableRow: 'tr', tableCell: 'td', tableHeader: 'th', bold: 'strong', italic: 'em',
  strike: 's', underline: 'u', code: 'code', highlight: 'mark',
}));

function htmlNode(node, anchors) {
  const attrs = node.attrs || {};
  const body = (node.content || []).map((child) => htmlNode(child, anchors)).join('');
  const tag = tags.get(node.type);
  if (tag) return `<${tag}>${body}</${tag}>`;
  switch (node.type) {
    case 'text': {
      let value = escapeHtml(node.text);
      for (const mark of node.marks || []) {
        const wrapper = tags.get(mark.type);
        if (wrapper) value = `<${wrapper}>${value}</${wrapper}>`;
        if (mark.type === 'link' && /^(https?:|mailto:|paperquay:|#)/i.test(mark.attrs?.href)) {
          value = `<a href="${escapeHtml(mark.attrs.href)}">${value}</a>`;
        }
      }
      return value;
    }
    case 'heading': {
      const level = [1, 2, 3, 4, 5, 6].includes(attrs.level) ? attrs.level : 2;
      return `<h${level}>${body}</h${level}>`;
    }
    case 'noteAnchorBlock':
    case 'noteAnchorLink': {
      const source = anchors.get(attrs.anchorId);
      const link = `<a href="paperquay://anchor/${escapeHtml(attrs.anchorId)}">${escapeHtml(source?.label || attrs.label || attrs.anchorId)}</a>`;
      return node.type === 'noteAnchorLink' ? link : `<blockquote>${link}${body || escapeHtml(source?.excerpt || attrs.excerpt)}</blockquote>`;
    }
    case 'hardBreak': return '<br>';
    case 'horizontalRule': return '<hr>';
    case 'hashTag': return `#${escapeHtml(attrs.tag || attrs.label)}`;
    case 'wikiLink': {
      const destination = attrs.heading ? `${attrs.label}#${attrs.heading}` : attrs.label;
      return escapeHtml(attrs.alias || destination.split('|').pop());
    }
    case 'image': return `<img src="${escapeHtml(attrs.src)}" alt="${escapeHtml(attrs.alt)}">`;
    case 'inlineMath':
    case 'blockMath': return `<code>${escapeHtml(attrs.latex)}</code>`;
    default: return body;
  }
}

function standaloneHtml(note, references, pdf) {
  const anchors = new Map((note.anchors || []).map((anchor) => [anchor.id, anchor]));
  const title = escapeHtml(note.title || 'Untitled');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:${pdf ? '' : " 'self' https: http:"}; base-uri 'none'">
<title>${title}</title><style>
body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.65 system-ui;overflow-wrap:anywhere}
img{max-width:100%;max-height:90vh}pre,blockquote{white-space:pre-wrap;padding:1em;background:whitesmoke}
table{border-collapse:collapse}td,th{border:1px solid;padding:.4em}h1,h2,h3{break-after:avoid}
@media print{body{margin:0;font-size:11pt}img,tr{break-inside:avoid}}
</style></head><body><h1>${title}</h1>${htmlNode(note.contentJson, anchors)}
${references ? `<h2>References</h2><div style="white-space:pre-wrap">${escapeHtml(references)}</div>` : ''}
</body></html>`;
}

async function printPdf(html) {
  const electron = getElectronModule();
  if (!electron) throw new Error('PDF export requires the Electron desktop runtime');
  const { BrowserWindow } = electron;
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  try {
    // loadFile also handles documents exceeding Chromium's data URL size limit.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-note-'));
    try {
      const file = path.join(dir, 'print.html');
      await fs.writeFile(file, html);
      await win.loadFile(file);
      return await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  } finally {
    win.destroy();
  }
}

async function imageSource(src, policy, extract, assets, pdf) {
  if (/^https?:\/\//i.test(src)) return pdf ? '' : new URL(src).href;
  const data = /^data:image\/(png|jpe?g|webp|gif|bmp|avif);base64,([\da-z+/=\s]+)$/i.exec(src);
  let bytes;
  let ext;
  if (data) {
    if (!extract) return src;
    ext = data[1].toLowerCase();
    bytes = Buffer.from(data[2], 'base64');
  } else {
    const local = /^file:/i.test(src) ? fileURLToPath(src) : src;
    if (!path.isAbsolute(local) || hasUnsafePathSyntax(local) || isUncPath(local)) throw new Error('Invalid image path');
    ext = path.extname(local).slice(1).toLowerCase();
    if (!/^(png|jpe?g|webp|gif|bmp|avif)$/.test(ext) || !policy.isReadAllowed(local)) {
      throw new Error('Image access denied');
    }
    bytes = await fs.readFile(local);
  }
  if (!extract) return `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${bytes.toString('base64')}`;
  const name = `image-${assets.files.length + 1}.${ext}`;
  assets.files.push({ name, bytes });
  return `${encodeURIComponent(assets.name)}/${name}`;
}

async function renderNote(context, source, options, assets) {
  const { noteStore, store, pathPolicy, renderPdf = printPdf } = context;
  const { format, citationStyle = 'none', extractImages } = options;
  const pdf = format === 'pdf';
  const note = structuredClone(source);
  note.contentJson ||= parseMarkdownToTiptap(note.contentText || note.content, { anchors: note.anchors });
  const refs = new Map();
  function addPaper(id, label = '') {
    if (!id) return;
    const key = canonicalPaperId(id);
    if (!refs.has(key)) refs.set(key, label || key);
  }

  async function prepare(node) {
    const attrs = node.attrs || {};
    if (node.type === 'image') {
      attrs.src = await imageSource(attrs.src, pathPolicy, extractImages && !pdf, assets, pdf);
    } else if (node.type === 'wikiLink') {
      const title = attrs.noteId && noteStore.getNote({ id: attrs.noteId })?.title;
      attrs.label = title || attrs.label || attrs.id || '';
    } else if (node.type === 'paperReference') {
      const id = attrs.paperId || attrs.id;
      addPaper(id, attrs.label);
      node.type = 'text';
      node.text = `@${attrs.label || id}`;
    }
    for (const child of node.content || []) await prepare(child);
  }
  // The store omits self references from note_paper_links.
  const inlineIds = extractPaperRefsFromJsonContent(note.contentJson);
  await prepare(note.contentJson);
  for (const id of inlineIds) addPaper(id);
  for (const id of note.linkedPaperIds || []) addPaper(id);
  addPaper(note.linkedPaperId);
  let references = '';
  if (citationStyle !== 'none' && refs.size) {
    const papers = Array.from(refs, ([id, label]) => {
      const paper = store.getPaper(id);
      return { ...paper, id, title: paper?.title || label };
    });
    references = formatCitations(papers, citationStyle, { numbered: citationStyle !== 'apa7' }).text;
  }
  if (format === 'markdown') {
    const body = serializeNoteMarkdown(note, new Map());
    return `# ${note.title || 'Untitled'}\n\n${body}${references ? `\n\n## References\n\n${references}` : ''}\n`;
  }
  const html = standaloneHtml(note, references, pdf);
  return pdf ? renderPdf(html) : html;
}

function createNoteExportCommands(context) {
  const { noteStore, pathPolicy } = context;
  async function run(options, folder) {
    const { targetDir, format, folderId, noteId } = options;
    if (!path.isAbsolute(targetDir) || hasUnsafePathSyntax(targetDir) || isUncPath(targetDir)) {
      throw new Error('Invalid export directory');
    }
    if (!pathPolicy.isWriteAllowed(path.join(targetDir, 'export.md'))) throw new Error('Export path denied');
    const root = await fs.realpath(targetDir);
    function checked(dir, name) {
      const file = path.join(dir, name);
      if (!isWithinRoot(file, root) || !pathPolicy.isWriteAllowed(file)) throw new Error('Export path denied');
      return file;
    }
    const files = [];
    const created = [];
    async function write(file, content) {
      const handle = await fs.open(file, 'wx');
      created.push(() => fs.unlink(file));
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
    }
    async function mkdir(dir) {
      await fs.mkdir(dir);
      created.push(() => fs.rmdir(dir));
    }
    async function unique(dir, title, extension) {
      const base = safeName(title);
      for (let n = 1; ; n++) {
        const name = n === 1 ? base : `${base} (${n})`;
        const target = checked(dir, name + extension);
        if (await fs.lstat(target).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        })) continue;
        if (extension && options.extractImages && await fs.stat(path.join(dir, name + '_assets')).catch(() => null)) continue;
        return { name, target };
      }
    }
    async function exportOne(note, dir) {
      if (!note || note.deletedAt) throw new Error('Note does not exist');
      const extension = format === 'markdown' ? '.md' : `.${format}`;
      const { name, target } = await unique(dir, note.title, extension);
      const assets = { name: name + '_assets', files: [] };
      const content = await renderNote(context, note, options, assets);
      if (assets.files.length) {
        const assetDir = checked(dir, assets.name);
        await mkdir(assetDir);
        for (const asset of assets.files) await write(checked(assetDir, asset.name), asset.bytes);
      }
      await write(target, content);
      files.push(target);
    }
    try {
      if (folder) {
        const folders = noteStore.listFolders();
        if (!folders.some((item) => item.id === folderId)) throw new Error('Folder does not exist');
        const notes = noteStore.listAllNotes();
        const visited = new Set();
        async function visit(id, dir) {
          if (visited.has(id)) throw new Error('Cyclic folder hierarchy');
          visited.add(id);
          for (const note of notes) {
            if (note.folderId === id && !note.deletedAt) await exportOne(note, dir);
          }
          for (const child of folders) {
            if (child.parentId !== id) continue;
            const { target } = await unique(dir, child.name, '');
            await mkdir(target);
            await visit(child.id, target);
          }
        }
        await visit(folderId, root);
      } else {
        await exportOne(noteStore.getNote({ id: noteId }), root);
      }
      return { files };
    } catch (error) {
      // Remove only entries we created exclusively. Never recurse into user folders.
      for (const undo of created.reverse()) await undo().catch(() => {});
      throw error;
    }
  }
  return {
    notes_export_note: (options) => run(options, false),
    notes_export_folder: (options) => run(options, true),
  };
}

module.exports = { createNoteExportCommands };
