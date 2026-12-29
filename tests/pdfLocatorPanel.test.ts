import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);

async function setupDomAndBundle(t: test.TestContext) {
  const dom = new JSDOM('<html><body><main></main></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  for (const name of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'FormData', 'requestAnimationFrame', 'localStorage']) {
    Object.defineProperty(globalThis, name, { configurable: true, value: Reflect.get(dom.window, name) });
  }
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

  const { createRoot } = require('react-dom/client');
  const { act, createElement } = require('react');
  const root = createRoot(document.querySelector('main'));

  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    stop();
  });

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { PdfLocatorPanel } from './src/features/literature/components/PdfLocatorPanel';
      `,
    },
    bundle: true,
    format: 'cjs',
    write: false,
    platform: 'node',
    packages: 'external',
    jsx: 'automatic',
  });

  const mod: { exports: { PdfLocatorPanel?: unknown } } = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);

  return {
    dom,
    PdfLocatorPanel: mod.exports.PdfLocatorPanel,
    root,
    act,
    createElement,
  };
}

test('PdfLocatorPanel renders candidate contexts, pageLabel, matchCount, geometryDiff, reasons, manual page entry, skip, undo, and error handling', async (t) => {
  const { dom, PdfLocatorPanel, root, act, createElement } = await setupDomAndBundle(t);

  // Hidden when single attachment and sourceRevision === 0.
  await act(async () => root.render(createElement(PdfLocatorPanel, {
    paper: {
      id: 'p-single',
      updatedAt: 1,
      sourceRevision: 0,
      primaryAttachmentId: 'a1',
      attachments: [{ id: 'a1', fileName: 'single.pdf', kind: 'pdf' }],
    },
  })));
  assert.equal(document.querySelector('button'), null);

  // Visible when sourceRevision > 0 (or >= 2 attachments).
  const calls: Array<{ command: string; request: Record<string, unknown> }> = [];
  let previewRows = [
    {
      noteId: 'n1',
      anchorId: 'anc-repeated-geom',
      excerpt: 'Optimum circulation distribution minimizes induced drag.',
      originalAttachmentId: 'att-old',
      originalPage: 15,
      originalName: 'adkins-old-29p.pdf',
      originalContentHash: 'a'.repeat(64),
      match: 'candidate',
      matchCount: 3,
      pageLabel: 'A-1',
      geometryDiff: {
        mismatch: true,
        anchorPageSize: [612, 792],
        targetPageSize: [792, 612],
        anchorRotation: null,
        targetRotation: 90,
        anchorCropBox: null,
        targetCropBox: [36, 48, 576, 744],
        targetMediaBox: [0, 0, 612, 792],
        widthDelta: 180,
        heightDelta: -180,
        sizeMismatch: true,
        rotationMismatch: true,
        cropBoxMismatch: true,
      },
      reasons: ['repeated-text', 'geometry-mismatch', 'source-detached'],
      choices: [
        { pageNumber: 1, pageLabel: 'i', occurrenceIndex: 0, pageMatchCount: 2, context: 'abstract occurrence one' },
        { pageNumber: 1, pageLabel: 'i', occurrenceIndex: 1, pageMatchCount: 2, context: 'abstract occurrence two' },
        { pageNumber: 5, pageLabel: 'A-1', occurrenceIndex: 0, pageMatchCount: 1, context: 'appendix occurrence three' },
      ],
      pageCount: 7,
      mappedPage: null,
      mappedPageLabel: null,
      skipped: false,
      token: 'tok-1',
    },
    {
      noteId: 'n2',
      anchorId: 'anc-scan',
      excerpt: 'Scanned table excerpt with no text layer',
      originalAttachmentId: null,
      originalPage: 2,
      originalName: null,
      originalContentHash: null,
      match: 'unresolved',
      matchCount: 0,
      pageLabel: null,
      geometryDiff: null,
      reasons: ['scan-no-text'],
      choices: [],
      pageCount: 7,
      mappedPage: null,
      mappedPageLabel: null,
      skipped: false,
      token: 'tok-2',
    },
  ];

  let failNextSave = false;

  Reflect.set(window, 'paperquay', {
    async invoke(command: string, args: { request: Record<string, unknown> }) {
      calls.push({ command, request: args.request });
      if (command === 'library_preview_pdf_locators') {
        return previewRows;
      }
      if (command === 'library_save_pdf_locator') {
        if (failNextSave) {
          failNextSave = false;
          throw new Error('LOCATOR_CONFLICT');
        }
        const { anchorId, action, pageNumber } = args.request;
        const current = previewRows.find((r) => r.anchorId === anchorId)!;
        const next = {
          ...current,
          token: `${current.token}-next`,
          mappedPage: action === 'accept' ? Number(pageNumber) : null,
          mappedPageLabel: action === 'accept' && Number(pageNumber) === 5 ? 'A-1' : null,
          skipped: action === 'skip',
        };
        previewRows = previewRows.map((r) => (r.anchorId === anchorId ? next : r));
        return next;
      }
      throw new Error(`Unexpected command: ${command}`);
    },
  });

  await act(async () => root.render(createElement(PdfLocatorPanel, {
    paper: {
      id: 'p-adkins',
      updatedAt: 10,
      sourceRevision: 1,
      primaryAttachmentId: 'att-new',
      attachments: [
        { id: 'att-new', fileName: 'adkins-7p.pdf', kind: 'pdf' },
        { id: 'att-missing', fileName: 'missing.pdf', kind: 'version-pdf', missing: true },
      ],
    },
  })));

  const findButton = (pattern: RegExp) =>
    [...document.querySelectorAll('button')].find((b) => pattern.test(b.textContent ?? ''));

  // Open dialog.
  const trigger = findButton(/复核摘录定位|Review excerpt locations/);
  assert.ok(trigger);
  await act(async () => trigger.click());

  // Missing attachments are excluded from target selector.
  const options = [...document.querySelectorAll('select option')].map((o) => o.textContent);
  assert.ok(options.includes('adkins-7p.pdf'));
  assert.equal(options.includes('missing.pdf'), false);

  // Trigger preview.
  const previewBtn = findButton(/预览匹配|Preview matches/);
  assert.ok(previewBtn);
  await act(async () => previewBtn.click());

  const section1 = document.querySelector('[data-locator-anchor="anc-repeated-geom"]')!;
  const section2 = document.querySelector('[data-locator-anchor="anc-scan"]')!;
  assert.ok(section1);
  assert.ok(section2);

  // Verify rich evidence rendering on section 1.
  assert.match(section1.textContent ?? '', /adkins-old-29p\.pdf/);
  assert.equal(section1.querySelector('[data-locator-match-count="3"]')?.textContent?.includes('3'), true);
  assert.equal(section1.querySelector('[data-locator-page-label="A-1"]')?.textContent?.includes('A-1'), true);
  assert.ok(section1.querySelector('[data-locator-reason="repeated-text"]'));
  assert.ok(section1.querySelector('[data-locator-reason="geometry-mismatch"]'));
  assert.ok(section1.querySelector('[data-locator-reason="source-detached"]'));
  const geomText = section1.querySelector('[data-locator-geometry-diff="true"]')?.textContent ?? '';
  assert.match(geomText, /612×792/);
  assert.match(geomText, /792×612/);
  assert.match(geomText, /90°/);
  assert.match(geomText, /36, 48, 576, 744/);
  // All 3 candidate contexts visible.
  assert.match(section1.textContent ?? '', /abstract occurrence one/);
  assert.match(section1.textContent ?? '', /abstract occurrence two/);
  assert.match(section1.textContent ?? '', /appendix occurrence three/);

  // Accept candidate page 5 (label A-1).
  const acceptP5 = [...section1.querySelectorAll('button')].find((b) => /5/.test(b.textContent ?? '') && /A-1/.test(b.textContent ?? ''));
  assert.ok(acceptP5);
  await act(async () => acceptP5.click());

  assert.equal(calls.at(-1)?.command, 'library_save_pdf_locator');
  assert.deepEqual(calls.at(-1)?.request, {
    paperId: 'p-adkins',
    attachmentId: 'att-new',
    noteId: 'n1',
    anchorId: 'anc-repeated-geom',
    token: 'tok-1',
    action: 'accept',
    pageNumber: 5,
  });

  // Undo button now appears on section 1.
  const undoBtn = [...section1.querySelectorAll('button')].find((b) => /撤销映射|Undo mapping/.test(b.textContent ?? ''));
  assert.ok(undoBtn);
  await act(async () => undoBtn.click());
  assert.equal(calls.at(-1)?.request.action, 'undo');

  // Section 2 (scanned / unresolved): shows fallback label, scan reason, manual guidance, and accepts manual page form.
  assert.ok(section2.querySelector('[data-locator-reason="scan-no-text"]'));
  const pageInput = section2.querySelector<HTMLInputElement>('input[name="page"]')!;
  assert.equal(pageInput.max, '7');
  pageInput.value = '4';
  const form = section2.querySelector('form')!;
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(calls.at(-1)?.request.action, 'accept');
  assert.equal(calls.at(-1)?.request.pageNumber, 4);

  // Skip action on section 2.
  const skipBtn = [...section2.querySelectorAll('button')].find((b) => /跳过|Skip/.test(b.textContent ?? ''));
  assert.ok(skipBtn);
  await act(async () => skipBtn.click());
  assert.equal(calls.at(-1)?.request.action, 'skip');

  // Conflict error surfaces in role="alert".
  failNextSave = true;
  await act(async () => skipBtn.click());
  const alertEl = document.querySelector('[role="alert"]');
  assert.ok(alertEl);
  assert.match(alertEl.textContent ?? '', /LOCATOR_CONFLICT/);
});

test('PdfLocatorPanel has zero hardcoded unlocalized Chinese strings outside l() calls', () => {
  const source = readFileSync(path.resolve('src/features/literature/components/PdfLocatorPanel.tsx'), 'utf8');
  const localized: Array<[number, number]> = [];
  for (const match of source.matchAll(/\b(?:l|pickLocaleText)\(/g)) {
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
  const inLocalized = (idx: number) => localized.some(([s, e]) => idx >= s && idx <= e);
  const offenders: string[] = [];
  let offset = 0;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
    if (!isComment) {
      for (let i = 0; i < line.length; i += 1) {
        if (/[\u4e00-\u9fff]/.test(line[i]) && !inLocalized(offset + i)) {
          offenders.push(trimmed);
          break;
        }
      }
    }
    offset += line.length + 1;
  }
  assert.deepEqual(offenders, []);
});
