import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildCorruptPdfBuffer, buildEncryptedPdfBuffer, buildSimplePdfBuffer } from './support/pdfFixtures.mjs';

const require = createRequire(import.meta.url);
const {
  ATTACHMENT_AVAILABILITY_STATES,
  createAttachmentAvailabilityCache,
  isWindowsCloudPlaceholderAttributes,
  probeAttachmentAvailability,
  probeAttachments,
  resolveAttachmentFilterRequest,
  resolveAttachmentFilters,
} = require('../electron/backend/libraryAttachmentAvailability.cjs');

const noCache = () => createAttachmentAvailabilityCache({ ttlMs: 0, negativeTtlMs: 0 });

test('attachment filters use current disk state and intersect existing paper ids', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-attachment-filter-'));
  const pdf = path.join(root, 'paper.pdf');
  const translated = path.join(root, 'translated.pdf');
  try {
    await fs.writeFile(pdf, 'pdf');
    await fs.writeFile(translated, 'pdf');
    const library = { settings: { storageDir: root }, papers: [
      { id: 'a', attachments: [{ kind: 'pdf', relativePath: 'paper.pdf', storedPath: 'old.pdf', missing: true }] },
      { id: 'b', attachments: [{ kind: 'translated-pdf', storedPath: translated, missing: false }] },
      { id: 'c', attachments: [{ kind: 'pdf', storedPath: path.join(root, 'missing.pdf'), missing: false }] },
      { id: 'd', attachments: [] },
    ] };
    const request = { search: 'x', hasPdf: true, paperIds: ['a', 'c'] };
    const cache = noCache();
    assert.deepEqual(await resolveAttachmentFilterRequest(request, library, { cache }), { search: 'x', paperIds: ['a'] });
    assert.deepEqual((await resolveAttachmentFilterRequest({ missingFile: true }, library, { cache })).paperIds, ['c']);
    assert.deepEqual((await resolveAttachmentFilterRequest({ hasTranslatedPdf: true, missingFile: false }, library, { cache })).paperIds, ['b']);
    assert.deepEqual((await resolveAttachmentFilterRequest({ hasPdf: false }, library, { cache })).paperIds, ['b', 'c', 'd']);
    assert.deepEqual((await resolveAttachmentFilterRequest({ hasPdf: true, paperIds: [] }, library, { cache })).paperIds, []);
    await fs.unlink(pdf);
    assert.deepEqual((await resolveAttachmentFilterRequest({ missingFile: true }, library, { cache })).paperIds, ['a', 'c']);
    await fs.writeFile(pdf, 'pdf');
    assert.deepEqual((await resolveAttachmentFilterRequest({ hasPdf: true }, library, { cache })).paperIds, ['a']);
    const noFilter = { search: 'untouched' };
    assert.strictEqual(await resolveAttachmentFilterRequest(noFilter, library, { cache }), noFilter);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('attachment filter commands keep page totals and selected ids consistent after files change', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-attachment-command-'));
  const appPaths = { dataDir: root, configPath: path.join(root, 'config.json'), libraryPath: path.join(root, 'library.json'), libraryDatabasePath: path.join(root, 'library.sqlite'), ragDatabasePath: path.join(root, 'rag.sqlite') };
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
  const store = createLibraryStore(appPaths);
  const file = path.join(root, 'paper.pdf');
  try {
    await fs.writeFile(file, '%PDF-1.4');
    const library = store.load();
    library.papers.push({ id: 'p1', title: 'Paper', year: '2020', keywords: [], importedAt: 1, updatedAt: 1, lastReadAt: null, readingProgress: 0, isFavorite: false, source: 'local', sortOrder: 0, authors: [], tags: [], categoryIds: [], attachments: [{ id: 'a1', paperId: 'p1', kind: 'pdf', storedPath: file, fileName: 'paper.pdf', mimeType: 'application/pdf', createdAt: 1, missing: false }] });
    store.save(library);
    const commands = createLibraryCommands({ appPaths, store, attachmentAvailabilityCache: noCache() });
    const request = { missingFile: true, paperIds: ['p1'] };
    assert.equal((await commands.library_query_papers({ request })).total, 0);
    await fs.unlink(file);
    assert.equal((await commands.library_query_papers({ request })).total, 1);
    assert.equal(await commands.library_count_papers({ request }), 1);
    assert.deepEqual(await commands.library_list_paper_ids({ request }), ['p1']);
    assert.deepEqual((await commands.library_list_papers({ request })).map((paper) => paper.id), ['p1']);
    assert.equal((await commands.library_query_papers({ request: { hasPdf: true } })).total, 0);
    assert.equal(store.getPaper('p1').attachments[0].missing, false);
    const missingResult = await commands.library_query_papers({ request: { missingFile: true } });
    assert.equal(missingResult.papers[0].attachments[0].missing, true);
    assert.equal(missingResult.papers[0].attachments[0].availability, 'missing');
    const saved = store.getPaper('p1');
    saved.attachments[0].missing = true;
    store.savePaper(saved);
    await fs.writeFile(file, '%PDF-1.4');
    const restored = await commands.library_query_papers({ request: { hasPdf: true } });
    assert.equal(restored.total, 1);
    assert.equal(restored.papers[0].attachments[0].missing, false);
    assert.equal(restored.papers[0].attachments[0].availability, 'available');
    assert.equal((await commands.library_list_papers({ request: { hasPdf: true } }))[0].attachments[0].missing, false);
    assert.equal(store.getPaper('p1').attachments[0].missing, true);
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('availability probe classifies healthy, missing, denied, cloud-only, encrypted, corrupt, and checking states', async () => {
  assert.deepEqual([...ATTACHMENT_AVAILABILITY_STATES], [
    'available',
    'missing',
    'denied',
    'cloud-only',
    'encrypted',
    'corrupt',
    'checking',
  ]);

  const root = path.resolve('.tmp-work', 'lifecycle-20261229', `avail-${Date.now()}`);
  await fs.mkdir(root, { recursive: true });
  try {
    const healthyPath = path.join(root, 'healthy.pdf');
    const missingPath = path.join(root, 'does-not-exist.pdf');
    const encryptedPath = path.join(root, 'encrypted.pdf');
    const corruptPath = path.join(root, 'corrupt.pdf');
    const truncatedPath = path.join(root, 'truncated.pdf');
    const emptyPath = path.join(root, 'empty.pdf');
    const cloudStubPath = path.join(root, 'onedrive-placeholder.pdf');

    await fs.writeFile(healthyPath, await buildSimplePdfBuffer());
    await fs.writeFile(encryptedPath, Buffer.from(buildEncryptedPdfBuffer(), 'latin1'));
    await fs.writeFile(corruptPath, buildCorruptPdfBuffer());
    await fs.writeFile(truncatedPath, Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\n', 'latin1'));
    await fs.writeFile(emptyPath, Buffer.alloc(0));
    await fs.writeFile(cloudStubPath, await buildSimplePdfBuffer());

    // 1. Healthy PDF
    assert.equal(await probeAttachmentAvailability(healthyPath), 'available');

    // 2. Missing file & empty path
    assert.equal(await probeAttachmentAvailability(missingPath), 'missing');
    assert.equal(await probeAttachmentAvailability(''), 'missing');

    // 3. Permission denied (EACCES and EPERM on stat and open)
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    assert.equal(await probeAttachmentAvailability(healthyPath, { stat: async () => { throw eacces; } }), 'denied');
    assert.equal(await probeAttachmentAvailability(healthyPath, { stat: async () => { throw eperm; } }), 'denied');
    assert.equal(await probeAttachmentAvailability(healthyPath, { open: async () => { throw eacces; } }), 'denied');

    // 4. Cloud-only placeholder (Windows offline/reparse/recall attributes, explicit marker, .icloud)
    assert.equal(isWindowsCloudPlaceholderAttributes(0x1000), true); // FILE_ATTRIBUTE_OFFLINE
    assert.equal(isWindowsCloudPlaceholderAttributes(0x40000), true); // FILE_ATTRIBUTE_RECALL_ON_OPEN
    assert.equal(isWindowsCloudPlaceholderAttributes(0x400000), true); // FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
    assert.equal(isWindowsCloudPlaceholderAttributes(0x400 | 0x100000), true); // REPARSE + UNPINNED
    assert.equal(isWindowsCloudPlaceholderAttributes('A O'), true);
    assert.equal(isWindowsCloudPlaceholderAttributes(0x20), false); // ARCHIVE only

    let hydrated = false;
    const guardOpen = async () => {
      hydrated = true;
      throw new Error('cloud-only placeholder must never be opened/hydrated');
    };
    assert.equal(
      await probeAttachmentAvailability(cloudStubPath, {
        readWindowsAttributes: async () => 0x00400400, // REPARSE + RECALL_ON_DATA_ACCESS
        open: guardOpen,
      }),
      'cloud-only',
    );
    assert.equal(
      await probeAttachmentAvailability(cloudStubPath, {
        attachment: { availability: 'cloud-only' },
        open: guardOpen,
      }),
      'cloud-only',
    );
    assert.equal(
      await probeAttachmentAvailability(cloudStubPath, {
        attachment: { source: 'cloud-placeholder' },
        open: guardOpen,
      }),
      'cloud-only',
    );
    assert.equal(
      await probeAttachmentAvailability(path.join(root, '.paper.pdf.icloud'), { open: guardOpen }),
      'cloud-only',
    );
    assert.equal(hydrated, false, 'cloud-only detection must not open or hydrate placeholder files');

    // 5. Encrypted PDF (/Encrypt)
    assert.equal(await probeAttachmentAvailability(encryptedPath), 'encrypted');

    // 6. Corrupt / truncated / zero-byte PDF
    assert.equal(await probeAttachmentAvailability(corruptPath), 'corrupt');
    assert.equal(await probeAttachmentAvailability(truncatedPath), 'corrupt');
    assert.equal(await probeAttachmentAvailability(emptyPath), 'corrupt');

    // 7. Checking state while probe is in-flight & explicit preserveChecking
    assert.equal(
      await probeAttachmentAvailability(healthyPath, {
        attachment: { availability: 'checking' },
        preserveChecking: true,
      }),
      'checking',
    );
    /** @type {() => void} */
    let releaseStat = () => {};
    const blockingStat = () => new Promise((resolve) => {
      releaseStat = () => resolve({ isFile: () => true, size: 10 });
    });
    const asyncCache = createAttachmentAvailabilityCache({
      ttlMs: 5000,
      stat: blockingStat,
    });
    const pendingPromise = asyncCache.readState(healthyPath);
    assert.equal(asyncCache.isChecking(healthyPath), true);
    assert.equal(asyncCache.peekState(healthyPath), 'checking');
    releaseStat();
    assert.equal(await pendingPromise, 'available');
    assert.equal(asyncCache.isChecking(healthyPath), false);
    assert.equal(asyncCache.peekState(healthyPath), 'available');

    // 8. resolveAttachmentFilters & probeAttachments populate attachment.availability cleanly
    //    without breaking legacy missing boolean semantics.
    const papers = [
      { id: 'p-ok', attachments: [{ id: 'a-ok', kind: 'pdf', storedPath: healthyPath, missing: true }] },
      { id: 'p-miss', attachments: [{ id: 'a-miss', kind: 'pdf', storedPath: missingPath, missing: false }] },
      { id: 'p-enc', attachments: [{ id: 'a-enc', kind: 'pdf', storedPath: encryptedPath, missing: false }] },
      { id: 'p-corrupt', attachments: [{ id: 'a-corrupt', kind: 'pdf', storedPath: corruptPath, missing: false }] },
      { id: 'p-cloud', attachments: [{ id: 'a-cloud', kind: 'pdf', storedPath: cloudStubPath, availability: 'cloud-only', missing: false }] },
    ];
    const filtered = await resolveAttachmentFilters({ hasPdf: true }, { settings: { storageDir: root }, papers }, { cache: noCache() });
    assert.deepEqual(filtered.request.paperIds, ['p-ok', 'p-enc', 'p-corrupt', 'p-cloud']);
    const applied = filtered.applyToPapers(papers);
    const byId = Object.fromEntries(applied.map((p) => [p.id, p.attachments[0]]));
    assert.equal(byId['p-ok'].availability, 'available');
    assert.equal(byId['p-ok'].missing, false);
    assert.equal(byId['p-miss'].availability, 'missing');
    assert.equal(byId['p-miss'].missing, true);
    assert.equal(byId['p-enc'].availability, 'encrypted');
    assert.equal(byId['p-enc'].missing, false);
    assert.equal(byId['p-corrupt'].availability, 'corrupt');
    assert.equal(byId['p-corrupt'].missing, false);
    assert.equal(byId['p-cloud'].availability, 'cloud-only');
    assert.equal(byId['p-cloud'].missing, false);

    // Denied preserves existing missing snapshot (never falsely marks deleted)
    const deniedCache = createAttachmentAvailabilityCache({
      ttlMs: 0,
      stat: async () => { throw eacces; },
    });
    const probedDenied = await probeAttachments(
      [{ id: 'a-denied', kind: 'pdf', storedPath: healthyPath, missing: false }],
      root,
      { cache: deniedCache },
    );
    assert.equal(probedDenied[0].availability, 'denied');
    assert.equal(probedDenied[0].missing, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
