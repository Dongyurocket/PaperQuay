// Run from the checkout with Node 24: node scripts/translated-pdf-language-packaged-e2e.mjs <win-unpacked>
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { fillWindowsFileDialog } from '../tests/support/windowsDialog.mjs';
import { PDFDocument } from 'pdf-lib';
import { launchPaperQuay } from '../tests/support/electronCdp.mjs';

assert.ok(process.platform === 'win32' && process.argv[2], 'Specify the unpacked Windows package directory');
const binary = path.resolve(process.argv[2], 'PaperQuay.exe');
await fs.access(binary);
const root = path.resolve('.tmp-work/tlang-e2e');
await fs.mkdir(root, { recursive: true });
const run = await fs.mkdtemp(path.join(root, 'run-'));
const profile = path.join(run, 'profile');
const env = { PYTHONNOUSERSITE: '1' };
for (const key of ['APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
  env[key] = path.join(run, key);
  await fs.mkdir(env[key]);
}
Object.assign(process.env, env);
const data = path.join(profile, 'PaperQuay');
await fs.mkdir(data, { recursive: true });
await fs.writeFile(path.join(data, '.paperquay-approved-roots.json'), JSON.stringify({ version: 1, readRoots: [run], writeRoots: [] }));
const original = path.join(run, 'Original.pdf');
const translation = path.join(run, 'Sample_und.pdf');
async function pdf(file, form) {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  page.drawText(path.basename(file), { x: 30, y: 600 });
  if (form) doc.getForm().createTextField('test-input').addToPage(page, { x: 30, y: 520, width: 200, height: 40 });
  doc.addPage().drawText('Second page');
  await fs.writeFile(file, await doc.save());
}
let app;
const failures = [];
const json = JSON.stringify;
const invoke = (cmd, args) => app.evaluate('window.paperquay.invoke(' + json(cmd) + ',' + json(args) + ')');
async function launch() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  app = await launchPaperQuay({
    appPath: null, electronBinaryPath: binary, userDataDir: profile, env, port,
    extraArgs: ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
  });
  await app.waitFor('Boolean(window.paperquay)');
}
const query = selector => 'document.querySelector(' + json(selector) + ')';
async function click(expr) {
  await app.waitFor('Boolean(' + expr + ')', { timeoutMs: 8000 });
  await app.evaluate('(' + expr + ').click()');
}
const byText = labels => '[...document.querySelectorAll(\'button,[role="menuitem"]\')].find(e=>e.getClientRects().length && !e.disabled && ' + json(labels) + '.includes(e.textContent.trim()))';
async function library() {
  await click(query('button[aria-label="Library"],button[aria-label="文库"]'));
  await click(query('[data-paper-row-id="' + paperId + '"]'));
}
async function reader() {
  await library();
  await app.evaluate(query('[data-paper-row-id="' + paperId + '"]') + '.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
  await app.waitFor('Boolean(' + query(versionSelector + ', [data-testid="reader-pdf-role-badge"]') + ')');
}
const versionSelector = 'select[aria-label="PDF 版本"],select[aria-label="PDF version"]';
const fieldSelector = '.reader-left-pane .annotationLayer input[type="text"]';
const labels = () => app.evaluate('[...(' + query(versionSelector) + '?.options || [])].map(o=>({text:o.text,value:o.value}))');
let paperId, targetId, fileName;
const read = () => invoke('library_get_paper', { paperId });
const target = paper => paper.attachments.find(a => a.id === targetId);
async function single(language) {
  await library();
  const menu = '[...document.querySelectorAll(\'section button[aria-haspopup="menu"]\')].find(b=>b.ariaLabel?.endsWith(' + json(fileName) + '))';
  await click(menu);
  await click(byText(['更改语言或版式', 'Change language or layout']));
  const input = query('[role="dialog"] input[placeholder="zh-CN"]');
  await setInput(input, language ?? '');
  await click(byText(['预览影响', 'Preview impact']));
  await click(byText(['确认更改', 'Confirm changes']));
  await app.waitFor('!' + input);
  fileName = target(await read()).fileName;
}
async function policy(value) {
  await library();
  const current = await invoke('library_get_settings', {});
  const settings = await invoke('library_update_settings', { settings: { pdfNamingConfig: { ...current.pdfNamingConfig, syncOnTranslatedLanguageUpdate: value } } });
  assert.equal(settings.pdfNamingConfig.syncOnTranslatedLanguageUpdate, value);
  await app.reload();
}
async function batch(language) {
  await library();
  if (!await app.evaluate('Boolean(' + query('[data-library-batch-bar]') + ')')) await click(query('button[title="Select all results"],button[title="全选当前结果"]'));
  await click(byText(['更多批量操作', 'More batch actions']));
  await click(byText(['设置译版语言', 'Set translated PDF language']));
  const checkbox = '[...document.querySelectorAll(\'[role="dialog"] tbody tr\')].find(row=>row.innerText.includes(' + json(fileName) + ')).querySelector("input")';
  if (!await app.evaluate('(' + checkbox + ').checked')) await click(checkbox);
  if (language === null) await click(query('[role="dialog"] label input[type="checkbox"]'));
  else {
    const input = query('[role="dialog"] input[aria-label="language code"],[role="dialog"] input[aria-label="语言代码"]');
    await setInput(input, language);
  }
  await click(byText(['保存 1 项变更', 'Save 1 change']));
  await app.waitFor('!' + query('#translated-language-batch-title'));
}
async function renameSettled(language) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (target(await read()).fileName.includes('_' + language)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const plan = await invoke('library_plan_pdf_asset_names', { request: { paperIds: [paperId], roles: ['translated'] } });
  console.log('rename pending', plan.operations.map(o => ({ status: o.executionStatus, reason: o.reason, proposed: o.proposedPath })));
  return false;
}
async function promptRename(language) {
  const pending = byText(['Normalize now', '立即整理']);
  try { await app.waitFor('Boolean(' + pending + ')', { timeoutMs: 2000 }); }
  catch { check('prompt offered for ' + language, false, true); return; }
  await click(pending);
  await click(byText(['Normalize (1)', '执行规范化 (1 项)']));
  check('prompt confirmed rename ' + language, await renameSettled(language), true);
  await click(byText(['Close', '关闭']));
}
async function readerSurfaces(language) {
  const attachment = target(await read());
  const options = await labels();
  const option = options.find(o => o.value === 'attachment:' + targetId);
  assert.ok(option, 'expected registered option for ' + targetId);
  const select = query(versionSelector);
  await app.evaluate(select + '.value=' + json(option.value) + ';' + select + '.dispatchEvent(new Event("change",{bubbles:true}))');
  await app.waitFor(query('button[aria-label^="Document information"]') + '?.title.includes(' + json(attachment.fileName) + ')');
  const info = await app.evaluate(query('button[aria-label^="Document information"]') + '.title');
  check('document information', info.split('\n').some(line => line.startsWith('PDF version:') && line.includes(language)), true);
  await app.evaluate(select + '.selectedIndex=0;' + select + '.dispatchEvent(new Event("change",{bubbles:true}))');
  await app.waitFor(select + '.selectedIndex===0 && Boolean(' + query('.reader-left-pane [data-pdf-phase="page-rendered"]') + ')');
  await new Promise(resolve => setTimeout(resolve, 350));
  await click(query('button[aria-label="PDF Compare"]:not(:disabled)'));
  const compareTitle = await app.waitFor(query('.pq-translated-pane-title') + '?.textContent');
  check('compare title', compareTitle.includes(language), true);
  await click(query('button[aria-label="Overview"]'));
  const section = query('aside[aria-label="Files"]');
  await app.waitFor('Boolean(' + section + ')');
  check('overview row', await app.evaluate('[...' + section + '.querySelectorAll("dd")].find(d=>d.title===' + json(attachment.fileName) + ')?.previousElementSibling.textContent.includes(' + json(language) + ')'), true);
  await click(query('button[aria-label="Reading"]'));
  await click(query('button[aria-label="Single PDF"]'));
}
async function setInput(input, value) {
  await app.evaluate('Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(' + input + ',' + json(value) + ');' + input + '.dispatchEvent(new Event("input",{bubbles:true}))');
}
function labelFor(options, attachment) {
  const matching = options.filter(o => o.value === 'attachment:' + attachment.id);
  assert.equal(matching.length, 1, 'expected one option for ' + attachment.id);
  return matching[0].text.replace(attachment.fileName, '');
}
async function verifyStored(name, language) {
  const paper = await read();
  const attachment = target(paper);
  check(name + ' metadata', attachment.language, language);
  const db = new DatabaseSync(path.join(data, 'paperquay-library.sqlite'), { readOnly: true });
  try {
    const record = db.prepare('SELECT language FROM attachments WHERE id=? AND paper_id=?').get(targetId, paperId);
    check(name + ' sqlite attachment', record?.language, language);
    const binding = db.prepare('SELECT language FROM pdf_attachment_bindings WHERE attachment_id=? AND paper_id=?').get(targetId, paperId);
    check(name + ' sqlite binding', binding?.language, language);
  } finally { db.close(); }
  return attachment;
}
async function verify(name, language, expression) {
  const attachment = await verifyStored(name, language);
  await reader();
  const label = labelFor(await labels(), attachment);
  console.log(json({ name, label, fileName: attachment.fileName }));
  check(name + ' option', expression.test(label), true);
}
async function verifyExternalNotifications() {
  const eventName = 'paperquay:native-paper-updated';
  const notify = detail => app.evaluate('window.dispatchEvent(new CustomEvent(' + json(eventName) + ',{detail:' + json(detail) + '}))');
  const release = Promise.withResolvers();
  const deliveries = [];
  async function publish(snapshot, gate) {
    const paper = await snapshot;
    await gate;
    assert.equal(paper.id, paperId);
    await notify({ paper });
    deliveries.push(target(paper).language);
  }

  // Both producer snapshots come from packaged IPC. Only their delivery is gated.
  const first = read();
  const known = await first;
  assert.equal(target(known).language, 'pt-BR');
  const delayed = publish(first, release.promise);
  try {
    await single(null);
    await verify('single clear', null, /language (?:pending|unconfirmed)/i);
    const cleared = await read();
    assert.equal(target(cleared).language, null);
    assert.equal(cleared.sourceRevision, known.sourceRevision);
    assert.ok(cleared.updatedAt > known.updatedAt);
    await publish(cleared);
    assert.deepEqual(deliveries, [null]);
  } finally {
    release.resolve();
    await delayed;
  }
  check('external snapshot delivery order', json(deliveries), json([null, 'pt-BR']));
  await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const cleared = await verifyStored('after delayed known snapshot', null);
  const fullLabel = language => 'Translated · ' + (language ?? 'Language pending') + ' · Single column · ' + cleared.fileName;
  const optionText = '[...(' + query(versionSelector) + '?.options ?? [])].find(o=>o.value===' + json('attachment:' + targetId) + ')?.text';
  check('mounted label after delayed known snapshot', await app.evaluate(optionText), fullLabel(null));

  // No versioned snapshot is sent for either write. Stay on the same mounted reader.
  async function editAndReread(from, to) {
    const result = await invoke('library_update_translated_pdf_languages', {
      request: { changes: [{ paperId, attachmentId: targetId, expectedLanguage: from, language: to }] },
    });
    assert.equal(result.changedCount, 1);
    check('label before ID-only notification', await app.evaluate(optionText), fullLabel(from));
    await notify({ paperId });
    await app.waitFor(optionText + '===' + json(fullLabel(to)), { timeoutMs: 5000 });
    check('mounted label after ID-only reread', await app.evaluate(optionText), fullLabel(to));
    await verifyStored('persisted ID-only reread', to);
  }
  await editAndReread(null, 'it');
  await editAndReread('it', null);
}

async function readerAttachFeedback(duplicate) {
  const formPdf = path.join(run, duplicate ? 'DuplicateReader.pdf' : 'AddReader.pdf');
  await pdf(formPdf, false);
  const [seed] = await invoke('library_import_pdfs', { request: { paths: [formPdf], importMode: 'copy' } });
  paperId = seed.paper.id;
  await app.reload();
  await reader();
  await click(query('button[aria-label="PDF Compare"]:not(:disabled)'));
  await click(byText(['Attach Translated PDF']));
  await fillWindowsFileDialog({ processId: app.child.pid, filePath: translation });
  await app.waitFor('Boolean(' + query('#attach-translated-language-title') + ')');
  // The reader offers Attach in the empty compare pane. Seed a concurrent import
  // while the confirmation is open to exercise both outcomes with an existing ID.
  const prior = await invoke('library_add_attachment', { request: { paperId, sourcePath: duplicate ? translation : path.join(run, 'Other.pdf'), kind: 'translated-pdf', language: 'de' } });
  const previous = prior.attachments.find(a => a.kind === 'translated-pdf');
  targetId = previous.id;
  await setInput(query('input[placeholder="e.g. pt-BR"]'), 'fr');
  await click(query('[role="dialog"] button[type="submit"]'));
  if (duplicate) {
    const action = byText(['Set language for this translated PDF']);
    await app.waitFor('Boolean(' + action + ')');
    check('duplicate feedback', await app.evaluate('document.body.innerText.includes("This translated PDF already exists")'), true);
    check('duplicate confirmation identifies file', await app.evaluate('document.body.innerText.includes(' + json(previous.fileName) + ')'), true);
    check('duplicate before explicit save', target(await read()).language, 'de');
    await click(action);
    const field = query('[role="dialog"] input[aria-label="Custom translated language tag"]');
    await app.waitFor('Boolean(' + field + ')');
    await setInput(field, 'pt-BR');
    await click(byText(['Save']));
    await app.waitFor('!' + field);
    check('confirmed duplicate updates original ID', target(await read()).language, 'pt-BR');
  } else {
    await app.waitFor('[...document.querySelectorAll(\'[role="status"],[role="alert"]\')].some(e=>e.textContent.includes("Translated PDF attached"))');
    const after = await read();
    const added = after.attachments.find(a => a.kind === 'translated-pdf' && a.id !== targetId);
    check('added feedback identifies a new attachment', added?.language, 'fr');
    check('added keeps prior attachment', target(after).language, 'de');
  }
}
async function translatedPageEdit() {
  await reader();
  await click(query('button[aria-label="Single PDF"]'));
  await app.evaluate(`window.pdfLoads = 0;
    const originalPost = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (message?.action === 'GetDocRequest') window.pdfLoads++;
      return originalPost.call(this,message,...args);
    };`);
  const select = query(versionSelector);
  const chosen = 'attachment:' + targetId;
  await app.evaluate(select + '.value=' + json(chosen) + ';' + select + '.dispatchEvent(new Event("change",{bubbles:true}))');
  await app.waitFor('window.pdfLoads>0 && ' + query('.reader-left-pane [data-pdf-phase="page-rendered"]') + ' && ' + query('button[aria-label^="Document information"]') + '.title.includes(' + json(fileName) + ')');
  const pane = '.reader-left-pane ';
  await click(query(pane + 'button[aria-label="Zoom in"]'));
  await click(query(pane + 'button[aria-label="Next page"]'));
  const page = query(pane + 'input[aria-label="Current page"]');
  await app.waitFor(page + '?.value==="2"');
  const scroll = query(pane + '.pdf-annotation-scroll');
  await app.evaluate(scroll + '.scrollTop+=71');
  await new Promise(resolve => setTimeout(resolve, 600));
  const snapshot = '({id:' + select + '.value,page:' + page + '.value,zoom:' + query(pane + 'button[aria-label^="Zoom presets"]') + '.textContent,scroll:' + scroll + '.scrollTop,loads:window.pdfLoads,compare:' + query('button[aria-label="PDF Compare"]') + '.getAttribute("aria-pressed")})';
  const before = await app.evaluate(snapshot);
  assert.ok(before.scroll > 0 && before.page === '2' && before.id === chosen);
  const tabId = await app.evaluate(query('[role="tablist"][aria-label="Open tabs"] [aria-selected="true"]') + '.id');
  await single('es');
  await click(query('[id="' + tabId + '"]'));
  await app.waitFor(query('button[aria-label^="Document information"]') + '?.title.includes("Translated · es")');
  await new Promise(resolve => setTimeout(resolve, 1000));
  const after = await app.evaluate(snapshot);
  console.log('mounted translated page before / after', json(before), json(after));
  check('same mounted translation state', json(after), json(before));
}
async function externalLayout() {
  const managed = target(await read());
  const external = path.join(run, 'External.pdf');
  const bytes = await fs.readFile(translation);
  const comment = bytes.indexOf(Buffer.from('%', 'ascii'), 1);
  assert.ok(comment > 0 && comment < 16);
  bytes[comment + 1] ^= 1;
  await fs.writeFile(external, bytes);
  const request = { paperId, action: 'attach-translation', sourcePath: external, importMode: 'keep', language: managed.language, variant: 'sbs' };
  const preview = await invoke('library_preview_attachment_change', { request });
  assert.deepEqual(preview.blockedReasons, []);
  await invoke('library_commit_attachment_change', { request: { ...request, requestId: 'external-layout-fixture', expectedUpdatedAt: preview.expectedUpdatedAt, previewVersion: preview.previewVersion } });
  const originalTarget = targetId;
  const linked = (await read()).attachments.find(a => a.variant === 'sbs');
  assert.ok(linked);
  check('same-size mixed layouts', linked.fileSize, managed.fileSize);
  check('same language across layouts', linked.language, managed.language);
  check('linked file path', path.normalize(linked.storedPath), path.normalize(external));
  targetId = linked.id;
  fileName = linked.fileName;
  await policy('auto');
  await single('ko');
  const plan = await invoke('library_plan_pdf_asset_names', { request: { paperIds: [paperId], roles: ['translated'] } });
  check('explicit external ownership excluded from naming plan', plan.operations.some(o => o.attachmentId === linked.id), false);
  await reader();
  const linkedOption = (await labels()).find(o => o.value === 'attachment:' + linked.id);
  check('external side-by-side label', linkedOption?.text.includes('ko · Side by side'), true);
  check('external language saved', target(await read()).language, 'ko');
  check('external bytes', Buffer.compare(await fs.readFile(external), bytes), 0);
  check('external path after edit', target(await read()).storedPath, linked.storedPath);
  targetId = originalTarget;
  fileName = target(await read()).fileName;
}
async function sharedPathRestart(otherId) {
  const before = target(await read());
  const fourth = path.join(run, 'Fourth.pdf');
  await pdf(fourth, false);
  await invoke('library_add_attachment', { request: {
    paperId, sourcePath: fourth, kind: 'translated-pdf', language: 'it',
  } });
  await app.stop();
  const db = new DatabaseSync(path.join(data, 'paperquay-library.sqlite'));
  try {
    // Synthesize historical rows while the isolated application is closed.
    const result = db.prepare('UPDATE attachments SET original_path=?,stored_path=?,relative_path=?,file_name=?,language=? WHERE paper_id=? AND id=?')
      .run(before.originalPath, before.storedPath, before.relativePath, before.fileName, ' UnKnOwN ', paperId, otherId);
    assert.equal(result.changes, 1);
    db.prepare('UPDATE pdf_attachment_bindings SET language=? WHERE attachment_id=?').run(' UnKnOwN ', otherId);
  } finally { db.close(); }
  await launch();
  const paper = await read();
  const other = paper.attachments.find(a => a.id === otherId);
  check('shared persisted path', other.storedPath, target(paper).storedPath);
  check('raw legacy placeholder preserved', other.language, ' UnKnOwN ');
  await reader();
  for (const [id, language] of [[targetId, before.language], [otherId, 'Language pending']]) {
    const option = (await labels()).find(o => o.value === 'attachment:' + id);
    check('same-path distinct ' + id, option?.text.includes(language), true);
    if (!option) continue;
    const select = query(versionSelector);
    await app.evaluate(select + '.value=' + json(option.value) + ';' + select + '.dispatchEvent(new Event("change",{bubbles:true}))');
    await app.waitFor(query('button[aria-label^="Document information"]') + '?.title.includes(' + json('PDF version: Translated · ' + language) + ')');
    check('same-path active ' + id, await app.evaluate(select + '.value'), option.value);
  }
  await click(query('button[aria-label="Overview"]'));
  const reveals = 'document.querySelectorAll(\'aside[aria-label="Files"] button[aria-label^="Show Translated PDF"]\')';
  await app.waitFor(reveals + '.length === 4');
  check('four overview locations', await app.evaluate(reveals + '.length'), 4);
  check('all overview locations enabled', await app.evaluate('[...' + reveals + '].every(button => !button.disabled)'), true);
  await click(query('button[aria-label="Reading"]'));
}
function check(name, value, expected) {
  console.log(json({ name, paperId, targetId, value, expected }));
  if (value !== expected) failures.push(name);
}
try {
  console.log('package SHA256', createHash('sha256').update(await fs.readFile(path.join(path.dirname(binary), 'resources/app.asar'))).digest('hex'));
  await pdf(original, true);
  await pdf(translation, false);
  await launch();
  const [seed] = await invoke('library_import_pdfs', { request: { paths: [original], importMode: 'copy' } });
  paperId = seed.paper.id;
  const attach = (extra = {}) => invoke('library_add_attachment', { request: { paperId, kind: 'translated-pdf', sourcePath: translation, ...extra } });
  const attached = await attach({ language: 'zh-CN' });
  const item = attached.attachments.find(a => a.kind === 'translated-pdf');
  targetId = item.id;
  const replaced = await attach({ replaceAttachmentId: targetId });
  check('compat omitted language', target(replaced).language, 'zh-CN');
  const cleared = await attach({ replaceAttachmentId: targetId, language: null });
  check('compat explicit clear', target(cleared).language, null);
  const baseline = await attach({ replaceAttachmentId: targetId, language: 'und' });
  fileName = target(baseline).fileName;
  await app.reload();
  await policy('off');
  await reader();
  await app.waitFor('Boolean(' + query(fieldSelector) + ')');
  await app.evaluate('window.fixtureField=' + query(fieldSelector) + ';fixtureField.focus()');
  await app.cdp.send('Input.insertText', { text: 'unsaved fixture' });
  await single('zh-CN');
  check('committed language', target(await read()).language, 'zh-CN');
  await reader();
  console.log('dirty options', await labels());
  check('dirty reader label', labelFor(await labels(), target(await read())).includes('zh-CN'), true);
  check('dirty input', await app.evaluate(query(fieldSelector) + '?.value'), 'unsaved fixture');
  check('same editor', await app.evaluate(query(fieldSelector) + ' === fixtureField'), true);
  await app.evaluate('(()=>{const s=' + query(versionSelector) + ';s.selectedIndex=1;s.dispatchEvent(new Event("change",{bubbles:true}));return true})()');
  await app.waitFor('Boolean(' + byText(['返回阅读器', 'Back to reader']) + ')');
  await click(byText(['返回阅读器', 'Back to reader']));
  check('cancel switch keeps form', await app.evaluate(query(fieldSelector) + '?.value'), 'unsaved fixture');
  const patched = await invoke('app_settings_patch', { patch: { uiLanguage: 'en-US' } });
  assert.equal(patched.ok, true);
  await app.stop();
  await launch();
  check('cold read', target(await read()).language, 'zh-CN');
  await reader();
  console.log('cold options', await labels());
  check('cold label', labelFor(await labels(), target(await read())).includes('zh-CN'), true);
  check('English after restart', await app.evaluate('document.documentElement.lang'), 'en-US');
  const old = await read();
  await single('pt-BR');
  await verify('single modify', 'pt-BR', /pt-BR/);
  await readerSurfaces('pt-BR');
  await verifyExternalNotifications();
  check('off preserves filename', target(await read()).fileName, target(old).fileName);
  await app.stop();
  await launch();
  await verify('cold after clear', null, /language (?:pending|unconfirmed)/i);
  await batch('zh-CN');
  await verify('batch set', 'zh-CN', /zh-CN/);
  await policy('auto');
  await batch('pt-BR');
  await renameSettled('pt-BR');
  await verify('batch modify', 'pt-BR', /pt-BR/);
  fileName = target(await read()).fileName;
  check('auto batch rename', fileName.includes('pt-BR'), true);
  await batch(null);
  await renameSettled('und');
  await verify('batch clear', null, /language (?:pending|unconfirmed)/i);
  fileName = target(await read()).fileName;
  await single('fr');
  await renameSettled('fr');
  await verify('single auto', 'fr', /\bfr\b/);
  fileName = target(await read()).fileName;
  check('auto single rename', fileName.includes('_fr'), true);
  await policy('prompt');
  await single('de');
  check('prompt before rename', target(await read()).fileName, fileName);
  await promptRename('de');
  fileName = target(await read()).fileName;
  await batch('fr');
  await promptRename('fr');
  fileName = target(await read()).fileName;
  const duplicate = await attach({ language: 'ja' });
  check('duplicate ID', duplicate.attachments.filter(a => a.kind === 'translated-pdf').length, 1);
  check('duplicate keeps language', target(duplicate).language, 'fr');
  const other = path.join(run, 'Other.pdf');
  await pdf(other, false);
  const added = await attach({ sourcePath: other, language: 'ja' });
  const otherId = added.attachments.find(a => a.kind === 'translated-pdf' && a.id !== targetId)?.id;
  check('new distinct ID', Boolean(otherId), true);
  const bulk = changes => invoke('library_update_translated_pdf_languages', { request: { changes } });
  const change = (id, from, to) => ({ paperId, attachmentId: id, expectedLanguage: from, language: to });
  async function rejected(name, changes, reason) {
    let message = '';
    try { await bulk(changes); } catch (error) { message = error.message; }
    console.log(name, message);
    check(name, reason.test(message), true);
  }
  await rejected('batch conflict', [change(targetId, 'fr', 'ja')], /TRANSLATION_CONFLICT/);
  check('conflict rollback', target(await read()).language, 'fr');
  await rejected('stale batch', [change(otherId, 'ja', 'de'), change(targetId, 'old', 'ko')], /译版语言已变化|language.*changed/i);
  check('stale rollback', (await read()).attachments.find(a => a.id === otherId)?.language, 'ja');
  const persisted = target(await read());
  check('managed bytes after language writes and renames', Buffer.compare(await fs.readFile(persisted.storedPath), await fs.readFile(translation)), 0);
  check('primary source generation', (await read()).sourceRevision, old.sourceRevision);
  await app.stop();
  await launch();
  await verify('final restart', 'fr', /\bfr\b/);
  await policy('off');
  await translatedPageEdit();
  await externalLayout();
  await sharedPathRestart(otherId);
  await readerAttachFeedback(false);
  await readerAttachFeedback(true);
  assert.deepEqual(failures, []);
} catch (error) {
  console.error('failed checks', failures, 'visible UI', await app?.evaluate('document.body.innerText.slice(-3500)').catch(() => null));
  throw error;
} finally {
  await app?.stop();
  await fs.rm(run, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
}
