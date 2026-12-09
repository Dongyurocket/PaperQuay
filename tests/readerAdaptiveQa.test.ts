import test from 'node:test';
import assert from 'node:assert/strict';

import { selectCitationCapsules } from '../src/features/reader/readerQaCitations.ts';
import {
  getReaderQaTabSnapshot,
  useReaderQaStore,
} from '../src/stores/useReaderQaStore.ts';

test('adaptive retrieval mode is an independent per-tab override', () => {
  useReaderQaStore.setState({ tabs: {} });
  useReaderQaStore.getState().setTabField('reader:a', 'qaRetrievalMode', 'adaptive');
  const a = getReaderQaTabSnapshot('reader:a');
  assert.equal(a?.qaRetrievalMode, 'adaptive');
  assert.equal(getReaderQaTabSnapshot('reader:b'), undefined);
});

test('citation capsules prioritize referenced evidence and fold unreferenced evidence above twelve', () => {
  const citations = Array.from({ length: 15 }, (_, index) => ({
    id: `e${index + 1}`,
    label: String(index + 1),
  }));
  const selected = selectCitationCapsules(citations, 'Evidence [S14] and [S2].');
  assert.deepEqual(selected.visible.slice(0, 2).map((citation) => citation.label), ['2', '14']);
  assert.equal(selected.visible.length, 12);
  assert.equal(selected.hiddenCount, 3);
});

test('citation capsules keep every item when there are twelve or fewer citations', () => {
  const citations = Array.from({ length: 12 }, (_, index) => ({
    id: `e${index + 1}`,
    label: String(index + 1),
  }));
  assert.deepEqual(selectCitationCapsules(citations, '[S1]'), {
    visible: citations,
    hiddenCount: 0,
  });
});
