import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
test.after(stop);

async function buildPanel(locale: 'en' | 'zh' = 'en') {
  const bundle = await build({
    entryPoints: ['./src/features/literature/components/PdfQualityPanel.tsx'],
    bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
    plugins: [{
      name: 'locale',
      setup(builder) {
        builder.onResolve({ filter: /\/AttachmentPreview$/ }, () => ({ path: 'viewer', namespace: 'viewer' }));
        builder.onLoad({ filter: /.*/, namespace: 'viewer' }, () => ({ contents: 'export default () => null;' }));
        builder.onResolve({ filter: /i18n\/uiLanguage$/ }, () => ({ path: 'locale', namespace: 'mock' }));
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `export const useLocaleText = () => (zh, en) => ${locale === 'zh' ? 'zh' : 'en'};`,
        }));
      },
    }],
  });
  const exports = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', bundle.outputFiles[0].text)(require, exports);
  return exports.exports.PdfQualityPanel;
}

test('persistent inspection and search checkpoints validate the plan before manual attachment preview', async t => {
  const PdfQualityPanel = await buildPanel('en');
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://paperquay.test/' });
  const storage = dom.window.localStorage;
  let revision = 7;
  const depths: unknown[] = [];
  let directory = '/tmp';
  const pages: unknown[] = [];
  let holdSearch = true;
  const paper = { id: 'paper', title: 'Private article', doi: 'https://doi.org/10.2514/3.23779', attachments: [], primaryAttachmentId: null, updatedAt: 7 };
  const links: string[] = [];
  const inspected: string[] = [];
  let release = () => {};
  const commits: Record<string, unknown>[] = [];
  let previews = 0;
  const candidate = { paperId: paper.id, fileName: 'a.pdf', sourcePath: '/tmp/a.pdf', source: 'local',
    contentHash: 'abc', status: 'consistent', evidence: [], fileSize: 200, pageCount: 7 };
  Object.assign(dom.window, { paperquay: { async invoke(command: string, args: {request:Record<string, unknown>; url:string; paperId:string}) {
    switch (command) {
      case 'open_external_url': links.push(args.url); return;
      case 'library_query_papers': return { papers: [paper, { ...paper, id: 'other', doi: null }], total: 2 };
      case 'library_inspect_pdf_identity': {
        const id = (args.request.paperIds as string[])[0];
        inspected.push(id);
        depths.push(args.request.depth);
        await new Promise<void>(resolve => { release = resolve; });
        return { items: [{ ...candidate, paperId: id, fileName: id + '.pdf' }] };
      }
      case 'select_directory':
        assert.equal(Reflect.get(args, 'approveWrite'), false);
        return directory;
      case 'library_find_pdf_candidates': {
        pages.push(args.request.cursor);
        if (holdSearch) await new Promise<void>(resolve => { release = resolve; });
        return { candidates: [candidate], total: 11, nextCursor: args.request.cursor === 0 ? 10 : null, warnings: [] };
      }
      case 'library_get_paper': return { ...paper, id: args.paperId, updatedAt: revision };
      case 'library_preview_attachment_change':
        previews++;
        return { paperId: paper.id, action: 'attach-original', expectedUpdatedAt: 7, previewVersion: 'token', before: {}, after: {},
          affectedFiles: [{ ...candidate, storedPath: candidate.sourcePath, contentHash: previews === 1 ? 'other' : 'abc' }],
          warnings: [], blockedReasons: [], affectedLocators: [], affectedJobs: [] };
      case 'library_commit_attachment_change':
        commits.push(args.request);
        return { warnings: [], reviewCount: 0, indexStatus: 'paused' };
      default: throw Error(command);
    }
  } } });
  let refreshed = false;
  dom.window.addEventListener('paperquay:native-paper-updated', () => { refreshed = true; });
  const originalCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const React = require('react');
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(async () => {
    await React.act(() => root.unmount());
    dom.window.close();
    globalThis.CustomEvent = originalCustomEvent;
    for (const name of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) Reflect.deleteProperty(globalThis, name);
  });
  let bulk = false;
  await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper })));
  async function remount(id = paper.id) {
    await React.act(() => root.render(null));
    await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper: { ...paper, id }, bulkPapers: bulk ? [paper, { ...paper, id: 'other', doi: null }] : undefined })));
  }
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes(text));
  async function waitFor(predicate: () => boolean) {
    for (let i = 0; !predicate() && i < 100; i++) {
      await React.act(async () => new Promise(resolve => setTimeout(resolve, 5)));
    }
    assert.ok(predicate(), document.body.textContent ?? '');
  }
  async function click(text: string) {
    const el = button(text);
    assert.ok(el && !el.disabled, document.body.textContent ?? '');
    await React.act(() => el.click());
  }
  assert.deepEqual(links, []);
  await click('DOI / publisher');
  assert.deepEqual(links, ['https://doi.org/10.2514/3.23779']);
  await click('CORE');
  assert.equal(links[1], 'https://core.ac.uk/search?q=10.2514%2F3.23779');
  assert.equal(button('Select all'), undefined);
  bulk = true;
  await remount();
  assert.equal(button('Check PDF against metadata'), undefined);
  await click('Select all');
  await React.act(() => document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await click('Check selected');
  await click('Pause');
  await React.act(async () => release());
  assert.deepEqual(inspected, ['paper']);
  assert.equal(storage.length, 1);
  let key = storage.key(0)!;
  const saved = storage.getItem(key)!;
  assert.doesNotMatch(key + saved, /\/tmp|\.pdf|Private article|doi.org|sourcePath|evidence/);
  bulk = false;
  await remount('unrelated');
  assert.ok(!button('Resume'));
  bulk = true;
  await remount();
  assert.match(document.body.textContent!, /1 \/ 2/);
  assert.deepEqual(inspected, ['paper']);
  revision++;
  await click('Resume');
  assert.match(document.body.textContent!, /changed/i);
  assert.deepEqual(inspected, ['paper']);
  revision--;
  await remount();
  await click('Resume');
  await click('Cancel');
  await React.act(async () => release());
  assert.deepEqual(inspected, ['paper', 'other']);
  assert.ok(!document.body.textContent?.includes('other.pdf'));
  await remount();
  await click('Resume');
  await React.act(async () => release());
  assert.deepEqual(inspected, ['paper', 'other', 'other']);
  assert.ok(document.body.textContent?.includes('other.pdf'));
  assert.deepEqual(depths, ['quick', 'quick', 'quick']);
  assert.equal(storage.getItem(key), null);
  storage.setItem(key, '{');
  await remount();
  assert.ok(!button('Resume'));
  storage.setItem(key, saved);
  await remount();
  await click('Discard');
  assert.equal(storage.getItem(key), null);
  bulk = false;
  await remount();
  await click('Local folder');
  await waitFor(() => pages.length === 1);
  key = storage.key(0)!;
  await click('Pause');
  await React.act(async () => release());
  await waitFor(() => Boolean(button('Resume')));
  assert.deepEqual(pages, [0]);
  assert.doesNotMatch(JSON.stringify(storage), /\/tmp|a\.pdf|Private article|sourcePath/);
  await remount();
  directory = '/different';
  await click('Resume');
  await waitFor(() => Boolean(document.querySelector('[role=alert]')));
  assert.deepEqual(pages, [0]);
  directory = '/tmp';
  holdSearch = false;
  candidate.contentHash = 'different';
  await click('Resume');
  await waitFor(() => Boolean(document.body.textContent?.includes('Folder contents changed')));
  assert.equal(storage.length, 1);
  assert.ok(!button('Preview'));
  await remount();
  candidate.contentHash = 'abc';
  await click('Resume');
  await waitFor(() => pages.length === 4 && storage.length === 0);
  assert.deepEqual(pages, [0, 0, 0, 10]);
  assert.equal(storage.length, 0);
  assert.equal(previews, 0);
  await click('Preview');
  assert.ok(!button('Confirm') || button('Confirm')?.disabled);
  await click('Preview');
  assert.equal(commits.length, 0);
  await click('Confirm');
  assert.equal(commits.length, 1);
  assert.equal(commits[0].previewVersion, 'token');
  assert.equal(commits[0].action, 'attach-original');
  assert.equal(commits[0].sourcePath, candidate.sourcePath);
  assert.equal(commits[0].rebuild, false);
  assert.ok(refreshed);
  await click('Check PDF against metadata');
  const inFlight = storage.getItem(key);
  assert.ok(inFlight);
  await remount();
  await React.act(async () => release());
  assert.equal(storage.getItem(key), inFlight);
  assert.match(document.body.textContent!, /0 \/ 1/);
  await click('Resume');
  await React.act(async () => release());
  assert.equal(storage.getItem(key), null);
});

test('external candidate selection, structured display, per-paper batch outcome ledger persistence, and directoryFingerprint resume check', async t => {
  const PdfQualityPanel = await buildPanel('en');
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://paperquay.test/' });
  const storage = dom.window.localStorage;
  const paper = {
    id: 'p1',
    title: 'Design of Optimum Propellers',
    doi: '10.2514/3.23779',
    attachments: [],
    primaryAttachmentId: null,
    updatedAt: 10,
  };
  const paper2 = { ...paper, id: 'p2', title: 'Second Paper', doi: '10.2514/3.23780' };
  const paper3 = { ...paper, id: 'p3', title: 'Third Paper', doi: null };

  const externalRequests: Array<Record<string, unknown>> = [];
  const openedUrls: string[] = [];
  const previewOwners: unknown[] = [];
  const FP_A = 'a'.repeat(64);
  const FP_B = 'b'.repeat(64);
  let activeFingerprint = FP_A;
  let holdInspect = true;
  let releaseInspect = () => {};
  let holdSearch = true;
  let searchCalls = 0;
  let releaseSearch = () => {};

  const localCandidate = {
    paperId: paper.id,
    fileName: 'adkins-1994.pdf',
    sourcePath: '/vault/adkins-1994.pdf',
    source: 'local',
    contentHash: 'd'.repeat(64),
    status: 'consistent',
    reason: null,
    evidence: [],
    fileSize: 327680,
    pageCount: 7,
    version: 'Version of Record',
  };

  Object.assign(dom.window, {
    paperquay: {
      async invoke(command: string, args: { request?: Record<string, unknown>; url?: string; paperId?: string }) {
        switch (command) {
          case 'open_external_url':
            openedUrls.push(String(args.url ?? ''));
            return;
          case 'library_query_external_pdf_candidates':
            externalRequests.push(args.request ?? {});
            return {
              queriedSources: args.request?.sources ?? [],
              deduplicatedCount: 1,
              candidates: [
                {
                  source: 'crossref',
                  versionDescription: 'Version of Record (PDF)',
                  publicUrl: 'https://arc.aiaa.org/doi/pdf/10.2514/3.23779',
                  fileSize: 524288,
                  pageCount: 7,
                  evidence: [
                    { field: 'doi', page: null, expected: '10.2514/3.23779', actual: '10.2514/3.23779', conflict: false },
                  ],
                  conflicts: [],
                },
                {
                  source: 'core',
                  versionDescription: 'Preprint (PDF)',
                  publicUrl: 'https://core.ac.uk/download/pdf/999.pdf',
                  fileSize: 409600,
                  pageCount: 9,
                  evidence: [
                    { field: 'pages', page: null, expected: '7', actual: '9', conflict: true },
                  ],
                  conflicts: ['pages'],
                },
              ],
              errors: [
                { source: 'doi', code: 'permission-denied', statusCode: 403, message: 'Forbidden' },
              ],
            };
          case 'library_preview_attachment_change':
            previewOwners.push(args.request?.paperId);
            return { paperId: args.request?.paperId, action: 'attach-original', expectedUpdatedAt: 10,
              previewVersion: 'test', blockedReasons: [], warnings: [], before: {}, after: {},
              affectedLocators: [], affectedJobs: [], affectedFiles: [{ storedPath: localCandidate.sourcePath, contentHash: localCandidate.contentHash }] };
          case 'library_query_papers':
            return { papers: [paper, paper2, paper3], total: 3 };
          case 'library_get_paper':
            return [paper, paper2, paper3].find(p => p.id === args.paperId) ?? paper;
          case 'library_inspect_pdf_identity': {
            const id = (args.request?.paperIds as string[])[0];
            if (holdInspect) await new Promise<void>(resolve => { releaseInspect = resolve; });
            if (id === 'p1') return { items: [{ ...localCandidate, paperId: 'p1', status: 'consistent', reason: null }] };
            if (id === 'p2') return { items: [{ ...localCandidate, paperId: 'p2', status: 'mismatch', reason: null }] };
            return { items: [{ ...localCandidate, paperId: 'p3', status: 'insufficient', reason: 'no-text' }] };
          }
          case 'select_directory':
            return '/vault';
          case 'library_find_pdf_candidates': {
            searchCalls += 1;
            if (holdSearch) await new Promise<void>(resolve => { releaseSearch = resolve; });
            return {
              candidates: [localCandidate],
              total: 15,
              nextCursor: args.request?.cursor === 0 ? 10 : null,
              warnings: [],
              directoryFingerprint: activeFingerprint,
            };
          }
          default:
            throw Error(`Unexpected command: ${command}`);
        }
      },
    },
  });

  const originalCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const React = require('react');
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(async () => {
    await React.act(() => root.unmount());
    dom.window.close();
    globalThis.CustomEvent = originalCustomEvent;
    for (const name of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) Reflect.deleteProperty(globalThis, name);
  });

  await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper })));
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes(text));
  async function click(text: string) {
    const el = button(text);
    assert.ok(el && !el.disabled, document.body.textContent ?? '');
    await React.act(() => el.click());
  }
  async function waitFor(predicate: () => boolean) {
    for (let i = 0; !predicate() && i < 100; i++) {
      await React.act(async () => new Promise(resolve => setTimeout(resolve, 5)));
    }
    assert.ok(predicate(), document.body.textContent ?? '');
  }

  // 1. User unchecks DOI source and queries only Crossref + CORE.
  const doiCheckbox = Array.from(document.querySelectorAll('label'))
    .find(label => label.textContent?.trim() === 'DOI')
    ?.querySelector<HTMLInputElement>('input[type=checkbox]');
  assert.ok(doiCheckbox);
  await React.act(() => doiCheckbox.click());
  await click('Query structured candidates');

  assert.equal(externalRequests.length, 1);
  assert.deepEqual(externalRequests[0].sources, ['crossref', 'core']);
  assert.equal(externalRequests[0].doi, '10.2514/3.23779');

  // Verify structured external candidate display (source, versionDescription, publicUrl, fileSize, pageCount, evidence, conflicts) and per-source error.
  const body = document.body.textContent ?? '';
  assert.match(body, /Version of Record \(PDF\)/);
  assert.match(body, /512 KiB/);
  assert.match(body, /7 pages/);
  assert.match(body, /https:\/\/arc\.aiaa\.org\/doi\/pdf\/10\.2514\/3\.23779/);
  assert.match(body, /Preprint \(PDF\)/);
  assert.match(body, /Conflicts:.*Pages/);
  assert.match(body, /Permission denied or authentication required \(HTTP 403\)/);

  // Clicking "Open public link" opens browser URL without auto-downloading or committing.
  await click('Open public link');
  assert.deepEqual(openedUrls, ['https://arc.aiaa.org/doi/pdf/10.2514/3.23779']);

  // 2. Batch outcome ledger persistence across pause -> remount -> resume.
  await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper, bulkPapers: [paper, paper2, paper3] })));
  assert.equal(button('Select papers'), undefined);
  await click('Select all');
  await click('Check selected');
  // Release p1 (consistent -> success), pause after p2 (mismatch -> conflict), leaving p3 pending.
  await React.act(async () => releaseInspect());
  await waitFor(() => (document.body.textContent ?? '').includes('1 / 3'));
  await click('Pause');
  await React.act(async () => releaseInspect());
  await waitFor(() => (document.body.textContent ?? '').includes('2 / 3'));

  const key = Object.keys(storage).find(key => key.startsWith('paperquay-pdf-quality-bulk-'))!;
  const persisted = JSON.parse(storage.getItem(key)!);
  assert.equal(persisted.plan.kind, 'inspection');
  assert.equal(persisted.plan.outcomes.p1.status, 'success');
  assert.equal(persisted.plan.outcomes.p2.status, 'conflict');
  assert.doesNotMatch(storage.getItem(key)!, /\/vault|\.pdf|Design of Optimum/);

  // Remount: saved ledger entries for p1 (Success) and p2 (Conflict) are immediately restored.
  await React.act(() => root.render(null));
  await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper, bulkPapers: [paper, paper2, paper3] })));
  assert.match(document.body.textContent!, /Success/);
  assert.match(document.body.textContent!, /Conflict/);

  // Resume finishes p3 (insufficient -> Failed) and clears checkpoint.
  holdInspect = false;
  await click('Resume saved task');
  await waitFor(() => (document.body.textContent ?? '').includes('3 / 3'));
  assert.match(document.body.textContent!, /Failed/);
  assert.equal(storage.getItem(key), null);

  // External lookup on paper 2 must not redirect a local preview from paper 1.
  holdSearch = false;
  await click('Local folder');
  await waitFor(() => Boolean(button('Preview')));
  const secondGroup = document.querySelector('[role="group"][aria-label$="Second Paper"]')!;
  const external = Array.from(secondGroup.querySelectorAll('button')).find(el => el.textContent?.includes('Query structured'))!;
  await React.act(() => external.click());
  assert.equal(externalRequests[externalRequests.length - 1]?.paperId, paper2.id);
  await click('Preview');
  assert.deepEqual(previewOwners, [paper.id]);
  await click('Skip candidate');
  holdSearch = true;
  searchCalls = 0;

  // 3. directoryFingerprint change detection on search resume.
  await click('Local folder');
  await waitFor(() => searchCalls === 1);
  await click('Pause');
  await React.act(async () => releaseSearch());
  await waitFor(() => Boolean(button('Resume')));

  const savedSearch = JSON.parse(storage.getItem(key)!);
  assert.equal(savedSearch.plan.kind, 'search');
  assert.equal(savedSearch.plan.directoryFingerprint, FP_A);

  // Remount, simulate directory fingerprint changing (e.g. file modified/added in folder), and resume.
  await React.act(() => root.render(null));
  await React.act(() => root.render(React.createElement(PdfQualityPanel, { paper, bulkPapers: [paper, paper2, paper3] })));
  activeFingerprint = FP_B;
  holdSearch = false;
  await click('Resume saved task');
  await waitFor(() => (document.body.textContent ?? '').includes('Folder contents changed. Start a new search.'));
});

test('PdfQualityPanel zh-CN status labels match all 6 canonical Chinese labels and has zero hardcoded unlocalized Chinese', async t => {
  // Static check: every CJK occurrence in PdfQualityPanel.tsx must be inside an inline l(...) helper call.
  const source = await readFile(path.resolve('src/features/literature/components/PdfQualityPanel.tsx'), 'utf8');
  const localized: Array<[number, number]> = [];
  for (const match of source.matchAll(/\bl\(/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    let quote: string | null = null;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { localized.push([open, i]); break; }
      }
    }
  }
  const inLocalized = (index: number) => localized.some(([s, e]) => index >= s && index <= e);
  for (let i = 0; i < source.length; i += 1) {
    if (/[\u4e00-\u9fff]/.test(source[i])) {
      assert.ok(inLocalized(i), `Found unlocalized Chinese character at offset ${i}: ${source.slice(Math.max(0, i - 20), i + 20)}`);
    }
  }

  // Runtime check: all 6 canonical English enums render the exact 6 Chinese labels in zh-CN mode.
  const PdfQualityPanelZh = await buildPanel('zh');
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://paperquay.test/' });
  const statuses = ['consistent', 'translation', 'mismatch', 'page-anomaly', 'duplicate', 'insufficient'] as const;
  const papers = statuses.map((status, idx) => ({
    id: `zh-${idx}`,
    title: `Paper ${status}`,
    doi: null,
    attachments: [],
    primaryAttachmentId: null,
    updatedAt: 1,
  }));
  Object.assign(dom.window, {
    paperquay: {
      async invoke(command: string, args: { request?: Record<string, unknown>; paperId?: string }) {
        if (command === 'library_query_papers') return { papers, total: papers.length };
        if (command === 'library_get_paper') return papers.find(p => p.id === args.paperId) ?? papers[0];
        if (command === 'library_inspect_pdf_identity') {
          const id = (args.request?.paperIds as string[])[0];
          const idx = Number(id.replace('zh-', ''));
          return {
            items: [{
              paperId: id,
              attachmentId: null,
              fileName: `${statuses[idx]}.pdf`,
              contentHash: 'c'.repeat(64),
              pageCount: 7,
              title: null,
              doi: null,
              reason: null,
              status: statuses[idx],
              evidence: [],
            }],
          };
        }
        throw Error(command);
      },
    },
  });
  const originalCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const React = require('react');
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(async () => {
    await React.act(() => root.unmount());
    dom.window.close();
    globalThis.CustomEvent = originalCustomEvent;
    for (const name of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) Reflect.deleteProperty(globalThis, name);
  });

  await React.act(() => root.render(React.createElement(PdfQualityPanelZh, { paper: papers[0], bulkPapers: papers })));
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find(el => el.textContent?.includes(text));
  assert.equal(button('选择多篇'), undefined);
  await React.act(() => button('全选')!.click());
  await React.act(() => button('检查所选')!.click());
  for (let i = 0; i < 60 && !(document.body.textContent ?? '').includes('6 / 6'); i++) {
    await React.act(async () => new Promise(resolve => setTimeout(resolve, 5)));
  }

  const text = document.body.textContent ?? '';
  for (const label of ['一致', '疑似译版', '疑似错配', '疑似页数异常', '重复候选', '证据不足']) {
    assert.ok(text.includes(label), `Missing Chinese status label "${label}" in rendered output`);
  }
});

test('checkpoint storage handles concurrent windows, corrupt data, invalid identifiers, outcomes ledger, directoryFingerprint and quota errors', async t => {
  const { openCheckpoint } = await import('../src/features/literature/components/PdfQualityCheckpoint.ts');
  const dom = new JSDOM('', { url: 'https://paperquay.test/' });
  Object.assign(globalThis, { window: dom.window });
  t.after(() => {
    dom.window.close();
    Reflect.deleteProperty(globalThis, 'window');
  });
  const storage = dom.window.localStorage;
  const plan = {
    kind: 'inspection' as const,
    deep: false,
    completed: [],
    papers: [{ id: 'p1', updatedAt: 1, primaryAttachmentId: 'att1', sourceRevision: 4, storedPath: 'C:/private/a.pdf' }],
    outcomes: {
      p1: { paperId: 'p1', status: 'skipped' as const, code: 'user-skipped', updatedAt: 42 },
    },
  };
  const first = openCheckpoint('p1');
  const other = openCheckpoint('p1');
  assert.ok(first.save(plan));
  assert.doesNotMatch(JSON.stringify(storage), /private|storedPath/);
  assert.equal(other.save(null), false);
  const reloaded = openCheckpoint('p1').initial;
  assert.equal(reloaded?.kind, 'inspection');
  assert.equal(reloaded?.outcomes?.p1?.status, 'skipped');
  assert.equal(openCheckpoint('C:/private/a.pdf').save(plan), false);

  // Reject invalid outcome status or invalid directoryFingerprint.
  assert.equal(
    first.save({
      ...plan,
      outcomes: { p1: { paperId: 'p1', status: 'invalid' as never, updatedAt: 1 } },
    }),
    false,
  );
  assert.equal(
    first.save({
      kind: 'search',
      paper: { id: 'p1', updatedAt: 1, primaryAttachmentId: null, sourceRevision: 1 },
      source: 'local',
      directoryHash: 'a'.repeat(64),
      directoryFingerprint: 'not-a-sha256',
      pages: [],
      total: 10,
      cursor: 0,
    }),
    false,
  );

  const key = storage.key(0)!;
  const raw = JSON.parse(storage.getItem(key)!);
  raw.plan.papers[0].updatedAt = -1;
  storage.setItem(key, JSON.stringify(raw));
  assert.equal(openCheckpoint('p1').initial, null);
  storage.clear();
  dom.window.Storage.prototype.setItem = () => { throw new Error('quota'); };
  assert.equal(openCheckpoint('p1').save(plan), false);
});
