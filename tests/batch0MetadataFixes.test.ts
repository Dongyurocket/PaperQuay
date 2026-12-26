import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { extractLocalPdfMetadataPreview } from '../src/services/pdfMetadata.ts';

const require = createRequire(import.meta.url);
const { createLibraryMetadataCommands } = require('../electron/backend/libraryMetadata.cjs');
const { createPdfMetadataCommands } = require('../electron/backend/pdfMetadataCommands.cjs');

async function lookup(title: string, items: object[], results: object[] = []) {
  const commands = createLibraryMetadataCommands({ store: { loadSettings: () => ({}) } });
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    return Response.json(url.hostname === 'api.crossref.org' ? { message: { items } } : { results });
  };
  try {
    const metadata = await commands.lookup_literature_metadata({ request: { title } });
    const crossref = requests.find((url) => url.hostname === 'api.crossref.org');
    assert.equal(crossref?.searchParams.get('rows'), '5');
    assert.equal(crossref?.searchParams.get('query.title'), title);
    return metadata;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('unrelated Crossref hits leave Chinese title lookup eligible for LLM fallback', async () => {
  assert.equal(await lookup('倾转旋翼气动噪声研究', [
    { title: ['Marine sediment samples'], DOI: '10.1234/wrong' },
    { DOI: '10.1234/untitled' },
  ]), null);
});

test('Crossref rejects a near miss below the shared threshold', async () => {
  const title = 'alpha beta gamma delta';
  const below = await lookup(title, [{ title: ['alpha beta gamma epsilon'] }]);
  assert.equal(below, null);
});

test('Crossref ranks cleaned titles and strips JATS and inline HTML from the best hit', async () => {
  const title = 'Rotor noise at high speed';
  const result = await lookup(title, [
    { title: ['Rotor noise at low speed'] },
    {
      title: ['<jats:title>Rotor <i>noise</i> at high speed</jats:title>'],
      abstract: '<jats:p>First <b>result</b>.</jats:p><p>Second result.</p>',
    },
  ]);
  assert.equal(result.title, title);
  assert.equal(result.abstractText, 'First result. Second result.');
});

test('title-only providers require pairwise agreement or a shared nonempty DOI', async () => {
  const query = 'alpha beta gamma delta epsilon';
  const open = { title: 'alpha beta gamma delta zeta' };
  const cross = { title: ['theta beta gamma delta epsilon'], abstract: 'Additional evidence' };
  const separate = await lookup(query, [cross], [open]);
  assert.equal(separate.source, 'openalex');
  assert.equal(separate.abstractText, null);
  const shared = await lookup(query, [{ ...cross, DOI: '10.1234/TEST' }], [
    { ...open, doi: 'https://doi.org/10.1234/test' },
  ]);
  assert.equal(shared.abstractText, cross.abstract);
  const matching = await lookup(query, [{ ...cross, title: [open.title] }], [open]);
  assert.equal(matching.abstractText, cross.abstract);
});

for (const prefix of ['DOI: ', 'https://doi.org/']) {
  test(`standalone ${prefix.trim()} survives PDF preview and stays out of title scoring`, async (t) => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pq-doi-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const file = path.join(dataDir, 'fixture.pdf');
    const pdf = await PDFDocument.create();
    const page = pdf.addPage();
    const title = 'Experimental Analysis of Rotor Noise';
    const doi = '10.1234/Example.123';
    page.drawText(prefix + doi, { x: 30, y: 780, size: 23 });
    page.drawText(title, { x: 30, y: 700, size: 16 });
    writeFileSync(file, await pdf.save());
    const commands = createPdfMetadataCommands({ appPaths: { dataDir }, approvedReadPaths: new Set([file]) });
    const payload = await commands.pdf_read_metadata_preview({ path: file });
    assert.equal(payload.detectedDoi, doi);
    assert.ok(payload.firstPageText.includes(prefix + doi));
    assert.deepEqual(payload.lines.map((line: { text: string }) => line.text), [title]);

    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { paperquay: { invoke: async () => payload } },
    });
    const raw = payload.firstPageText;
    payload.firstPageText = title;
    const preview = await extractLocalPdfMetadataPreview(file);
    assert.equal(preview.doi, doi);
    assert.equal(preview.title, title);
    delete payload.detectedDoi;
    payload.firstPageText = raw;
    assert.equal((await extractLocalPdfMetadataPreview(file)).doi, doi);
  });
}
