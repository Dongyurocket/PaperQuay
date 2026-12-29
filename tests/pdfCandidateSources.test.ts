import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  SUPPORTED_EXTERNAL_SOURCES,
  queryExternalPdfCandidates,
  createPdfCandidateSourceCommands,
} = require('../electron/backend/pdfCandidateSources.cjs');

function makeHttpError(status: number, message = `HTTP ${status}`) {
  const error = new Error(message) as Error & { code?: string; status?: number };
  error.code = 'HTTP_STATUS';
  error.status = status;
  return error;
}

test('queryExternalPdfCandidates normalizes DOI, Crossref, and CORE candidates and deduplicates by DOI/URL with zero real sockets', async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error('Unexpected real network call during offline unit test');
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls: Array<{ url: string; source: string; headers?: Record<string, string> }> = [];
  const stubFetchJson = async (url: string, options: { source: string; headers?: Record<string, string> }) => {
    calls.push({ url, source: options.source, headers: options.headers });
    if (options.source === 'doi') {
      return {
        DOI: '10.2514/3.23779',
        title: 'Design of Optimum Propellers',
        URL: 'https://doi.org/10.2514/3.23779',
        issued: { 'date-parts': [[1994]] },
        author: [{ given: 'Charles N.', family: 'Adkins' }, { given: 'Robert H.', family: 'Liebeck' }],
        page: '676-682',
        type: 'journal-article',
      };
    }
    if (options.source === 'crossref') {
      return {
        message: {
          DOI: '10.2514/3.23779',
          title: ['Design of Optimum Propellers'],
          URL: 'https://arc.aiaa.org/doi/10.2514/3.23779',
          published: { 'date-parts': [[1994]] },
          author: [{ given: 'Charles N.', family: 'Adkins' }],
          page: '676-682',
          link: [
            {
              URL: 'https://arc.aiaa.org/doi/pdf/10.2514/3.23779',
              'content-type': 'application/pdf',
              'content-version': 'vor',
              fileSize: 524288,
            },
          ],
        },
      };
    }
    if (options.source === 'core') {
      return {
        results: [
          {
            // Duplicate URL of the Crossref PDF should deduplicate.
            doi: '10.2514/3.23779',
            title: 'Design of Optimum Propellers',
            yearPublished: 1994,
            authors: [{ name: 'Charles N. Adkins' }],
            downloadUrl: 'https://arc.aiaa.org/doi/pdf/10.2514/3.23779/',
            fileSize: 524288,
            pageCount: 7,
          },
          {
            // Distinct repository preprint without matching DOI should stay as a separate candidate.
            doi: '10.48550/arXiv.2401.01234',
            title: 'Design of Optimum Propellers',
            yearPublished: 1995,
            authors: [{ name: 'Charles N. Adkins' }],
            downloadUrl: 'https://core.ac.uk/download/pdf/987654.pdf',
            fileSize: 410000,
            pageCount: 9,
            documentType: 'preprint',
          },
        ],
      };
    }
    throw new Error(`Unexpected source: ${options.source}`);
  };

  assert.deepEqual([...SUPPORTED_EXTERNAL_SOURCES], ['doi', 'crossref', 'core']);

  const result = await queryExternalPdfCandidates(
    {
      doi: 'https://doi.org/10.2514/3.23779',
      title: 'Design of Optimum Propellers',
      year: 1994,
      authors: [{ name: 'Charles N. Adkins', familyName: 'Adkins' }],
      pages: '676-682',
      sources: ['doi', 'crossref', 'core'],
    },
    { fetchJson: stubFetchJson },
  );

  assert.deepEqual(result.queriedSources, ['doi', 'crossref', 'core']);
  assert.deepEqual(result.errors, []);
  assert.equal(calls.length, 3);
  // DOI + Crossref + CORE #1 share DOI 10.2514/3.23779 -> collapsed into 1 richest direct-PDF candidate; CORE #2 stays distinct.
  assert.equal(result.deduplicatedCount, 2);
  assert.equal(result.candidates.length, 2);

  const primary = result.candidates[0];
  assert.equal(primary.source, 'crossref');
  assert.equal(primary.publicUrl, 'https://arc.aiaa.org/doi/pdf/10.2514/3.23779');
  assert.equal(primary.versionDescription, 'Version of Record (PDF)');
  assert.equal(primary.fileSize, 524288);
  assert.equal(primary.pageCount, 7);
  assert.deepEqual(primary.conflicts, []);
  assert.ok(primary.evidence.some((e: { field: string; conflict: boolean }) => e.field === 'doi' && !e.conflict));

  const alternate = result.candidates[1];
  assert.equal(alternate.source, 'core');
  assert.equal(alternate.publicUrl, 'https://core.ac.uk/download/pdf/987654.pdf');
  assert.equal(alternate.fileSize, 410000);
  assert.equal(alternate.pageCount, 9);
  assert.deepEqual(alternate.conflicts.sort(), ['doi', 'pages', 'year']);
});

test('queryExternalPdfCandidates classifies HTTP 401/403 permission-denied, HTTP 404 not-found, and HTTP 500/timeout service-error independently', async () => {
  const result401 = await queryExternalPdfCandidates(
    {
      doi: '10.2514/3.23779',
      title: 'Design of Optimum Propellers',
      sources: ['doi', 'crossref', 'core'],
    },
    {
      fetchJson: async (_url: string, options: { source: string }) => {
        if (options.source === 'doi') throw makeHttpError(401, 'DOI resolver HTTP 401: Unauthorized');
        if (options.source === 'crossref') throw makeHttpError(404, 'Crossref API HTTP 404: Resource not found');
        if (options.source === 'core') throw makeHttpError(500, 'CORE API HTTP 500: Internal Server Error');
        return null;
      },
    },
  );

  assert.deepEqual(result401.candidates, []);
  assert.equal(result401.errors.length, 3);
  assert.deepEqual(
    result401.errors.map((e: { source: string; code: string; statusCode: number | null }) => ({
      source: e.source,
      code: e.code,
      statusCode: e.statusCode,
    })),
    [
      { source: 'doi', code: 'permission-denied', statusCode: 401 },
      { source: 'crossref', code: 'not-found', statusCode: 404 },
      { source: 'core', code: 'service-error', statusCode: 500 },
    ],
  );

  // HTTP 403 and HTTP_TIMEOUT are also mapped accurately while a healthy selected source still succeeds.
  const result403Timeout = await queryExternalPdfCandidates(
    {
      doi: '10.2514/3.23779',
      title: 'Design of Optimum Propellers',
      sources: ['doi', 'crossref', 'core'],
    },
    {
      fetchJson: async (_url: string, options: { source: string }) => {
        if (options.source === 'doi') throw makeHttpError(403, 'DOI resolver HTTP 403: Forbidden');
        if (options.source === 'crossref') {
          const timeoutErr = new Error('Crossref API request timed out after 12000 ms') as Error & { code?: string };
          timeoutErr.code = 'HTTP_TIMEOUT';
          throw timeoutErr;
        }
        return {
          results: [{
            doi: '10.2514/3.23779',
            title: 'Design of Optimum Propellers',
            downloadUrl: 'https://core.ac.uk/download/pdf/111.pdf',
            fileSize: 102400,
            pageCount: 7,
          }],
        };
      },
    },
  );

  assert.equal(result403Timeout.candidates.length, 1);
  assert.equal(result403Timeout.candidates[0].source, 'core');
  assert.deepEqual(
    result403Timeout.errors.map((e: { source: string; code: string; statusCode: number | null }) => ({
      source: e.source,
      code: e.code,
      statusCode: e.statusCode,
    })),
    [
      { source: 'doi', code: 'permission-denied', statusCode: 403 },
      { source: 'crossref', code: 'service-error', statusCode: null },
    ],
  );
});

test('privacy boundary: queries only selected sources and transmits only public DOI or title via command factory', async () => {
  const outgoing: Array<{ url: string; headers?: Record<string, string> }> = [];
  const privatePaper = {
    id: 'paper-secret-id-999',
    title: 'Design of Optimum Propellers',
    doi: '10.2514/3.23779',
    year: '1994',
    pages: '676-682',
    authors: [{ name: 'Charles N. Adkins', familyName: 'Adkins' }],
    userNote: 'CONFIDENTIAL_LAB_NOTE_XYZ',
    abstractText: 'PRIVATE_UNPUBLISHED_ABSTRACT_ABC',
    tags: ['SECRET_TAG_123'],
    categories: ['INTERNAL_CAT_456'],
    attachments: [{ id: 'att-1', kind: 'pdf', storedPath: 'C:/Users/secret/vault/private.pdf' }],
  };

  let storeWrites = 0;
  const commands = createPdfCandidateSourceCommands({
    store: {
      getPaper: (id: string) => (id === privatePaper.id ? privatePaper : null),
      savePaper: () => { storeWrites += 1; },
    },
    fetchJson: async (url: string, options: { headers?: Record<string, string> }) => {
      outgoing.push({ url, headers: options.headers });
      return {
        message: {
          DOI: '10.2514/3.23779',
          title: ['Design of Optimum Propellers'],
          URL: 'https://doi.org/10.2514/3.23779',
        },
      };
    },
  });

  // Query ONLY 'crossref' — 'doi' and 'core' must NOT be contacted.
  const res = await commands.library_query_external_pdf_candidates({
    request: {
      paperId: privatePaper.id,
      sources: ['crossref'],
    },
  });

  assert.deepEqual(res.queriedSources, ['crossref']);
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].url, 'https://api.crossref.org/works/10.2514%2F3.23779');
  const serializedOutbound = JSON.stringify(outgoing);
  for (const forbidden of [
    'CONFIDENTIAL_LAB_NOTE_XYZ',
    'PRIVATE_UNPUBLISHED_ABSTRACT_ABC',
    'SECRET_TAG_123',
    'INTERNAL_CAT_456',
    'private.pdf',
    'paper-secret-id-999',
  ]) {
    assert.equal(serializedOutbound.includes(forbidden), false, `Outbound request leaked private data: ${forbidden}`);
  }
  assert.equal(storeWrites, 0);

  // Title-only query (when DOI absent) sends only the public title and skips doi.org with structured not-found.
  outgoing.length = 0;
  const titleOnly = await queryExternalPdfCandidates(
    {
      doi: null,
      title: 'Design of Optimum Propellers',
      sources: ['doi', 'crossref'],
    },
    {
      fetchJson: async (url: string, options: { headers?: Record<string, string> }) => {
        outgoing.push({ url, headers: options.headers });
        return { message: { items: [] } };
      },
    },
  );
  assert.deepEqual(titleOnly.queriedSources, ['crossref']);
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].url, 'https://api.crossref.org/works?query.title=Design%20of%20Optimum%20Propellers&rows=5');
  assert.equal(titleOnly.errors.length, 1);
  assert.equal(titleOnly.errors[0].source, 'doi');
  assert.equal(titleOnly.errors[0].code, 'not-found');

  // Strict input validation rejects empty sources, unknown sources, unknown fields, and unknown paperId.
  await assert.rejects(
    commands.library_query_external_pdf_candidates({ request: { paperId: privatePaper.id, sources: [] } }),
  );
  await assert.rejects(
    commands.library_query_external_pdf_candidates({ request: { paperId: privatePaper.id, sources: ['scihub' as never] } }),
  );
  await assert.rejects(
    commands.library_query_external_pdf_candidates({
      request: { paperId: privatePaper.id, sources: ['crossref'], autoDownload: true } as never,
    }),
  );
  await assert.rejects(
    commands.library_query_external_pdf_candidates({ request: { paperId: 'missing-paper', sources: ['crossref'] } }),
    /unknown-paper/,
  );
});
