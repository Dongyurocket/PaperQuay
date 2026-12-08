import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCachedPdfjsRepairPatch } from '../src/features/reader/pdfjsRepairPatch.ts';
import { computeRepairBlockOrigHash } from '../src/shared/pdfjsBlockRepairCore.cjs';
import type { MineruPage } from '../src/types/reader.ts';

test('cached library preview applies a matching PDF.js sidecar before flattening', async () => {
  const original: MineruPage[] = [[
    { type: 'paragraph', content: { text: 'left � right' } },
  ]];
  const block = original[0][0];
  const sourceSignature = 'content_list_v2.json:123.5:42';
  const patch = {
    schemaVersion: 1,
    sourceSignature,
    blocks: {
      'page-1-block-1': {
        origHash: computeRepairBlockOrigHash(block),
        spans: { 'content.text': 'left $c$ right' },
      },
    },
  };

  const result = await applyCachedPdfjsRepairPatch(
    'C:/cache/paper/content_list_v2.json',
    original,
    async (directory) => {
      assert.equal(directory, 'C:/cache/paper');
      return { sourceSignature, patch, pdfFingerprint: '', fallbackOriginPdfPath: null };
    },
  );
  assert.equal(result.patched, true);
  assert.equal((result.pages[0][0].content as Record<string, unknown>).text, 'left $c$ right');
  assert.equal((original[0][0].content as Record<string, unknown>).text, 'left � right');
});

test('cached library preview ignores stale or unreadable PDF.js sidecars', async () => {
  const original: MineruPage[] = [[
    { type: 'paragraph', content: { text: 'left � right' } },
  ]];
  const patch = {
    schemaVersion: 1,
    sourceSignature: 'content_list_v2.json:stale:1',
    blocks: {
      'page-1-block-1': {
        origHash: computeRepairBlockOrigHash(original[0][0]),
        spans: { 'content.text': 'left $c$ right' },
      },
    },
  };

  const stale = await applyCachedPdfjsRepairPatch(
    'C:/cache/paper/content_list_v2.json',
    original,
    async () => ({ sourceSignature: 'content_list_v2.json:current:2', patch }),
  );
  assert.equal(stale.patched, false);
  assert.equal(stale.pages, original);

  const unreadable = await applyCachedPdfjsRepairPatch(
    'C:/cache/paper/content_list_v2.json',
    original,
    async () => { throw new Error('sidecar read failed'); },
  );
  assert.equal(unreadable.patched, false);
  assert.equal(unreadable.pages, original);
});
