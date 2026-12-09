import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createEvidenceRegistry, canonicalDocumentKey, cleanQuery, estimateTokens, trimToTokens } =
  require('../electron/backend/qaEvidenceRegistry.cjs');

function chunk(overrides = {}) {
  return { documentKey: 'native-library:doc-a', sourceType: 'pdf-text', chunkId: 'a1', pageIndex: 0, text: '真实分块', ...overrides };
}

test('Round-0 seeds keep input order; native aliases dedupe and later evidence never reuses IDs', () => {
  const registry = createEvidenceRegistry({
    seedCitations: [chunk({ id: 'old-id' }), chunk({ chunkId: 'a2', text: 'second' }), chunk({ documentKey: 'doc-a' })],
  });
  assert.deepEqual(registry.listCitations().map((citation) => citation.id), ['cite:1', 'cite:2']);
  assert.deepEqual(registry.listCitations().map((citation) => citation.label), ['1', '2']);
  const duplicate = registry.registerEvidence(chunk({ documentKey: 'doc-a', text: 'a repeated longer payload' }));
  assert.deepEqual(duplicate, { citationId: 'S1', alreadySeen: true, citation: registry.listCitations()[0] });
  assert.equal(duplicate.citation.documentKey, 'native-library:doc-a', 'inverse lookup preserves the original key');
  assert.equal(registry.registerEvidence(chunk({ sourceType: 'mineru-markdown' })).citationId, 'S3');
  assert.equal(registry.registerEvidence(chunk({ documentKey: 'doc-b' })).citationId, 'S4');
  assert.equal(registry.registerEvidence(chunk({ chunkId: 'a3' })).citationId, 'S5');
  assert.equal(registry.getByCitationId('S2').chunkId, 'a2');
  assert.equal(registry.getByCitationId('S200'), null);
});

test('citation handles normalize S1, s1, numeric labels and cite:1 while retaining the original chunk locator', () => {
  const registry = createEvidenceRegistry();
  const registered = registry.registerEvidence(chunk());
  assert.equal(registered.citationId, 'S1');
  assert.equal(registered.citation.id, 'cite:1');
  assert.equal(registered.citation.label, '1');
  assert.equal(registered.alreadySeen, false);
  for (const input of ['S1', 's1', '1', 'cite:1']) {
    assert.deepEqual(registry.getByCitationId(input), {
      ...registered.citation, citationId: 'S1',
    }, input);
    assert.equal(registry.getByCitationId(input).documentKey, 'native-library:doc-a');
    assert.equal(registry.getByCitationId(input).sourceType, 'pdf-text');
    assert.equal(registry.getByCitationId(input).chunkId, 'a1');
  }
  for (const input of ['S0', 'cite:0', 'cite:2', '', undefined, 1]) assert.equal(registry.getByCitationId(input), null);
  assert.equal(registry.listCitations()[0].citationId, undefined, 'frontend citations keep the DocumentChatCitation shape');
  assert.equal(registry.registerEvidence(chunk({ documentKey: 'doc-a' })).citationId, 'S1');
  assert.equal(registry.registerEvidence(chunk({ chunkId: 'next' })).citationId, 'S2');
});

test('P handles resolve bare IDs, native-library aliases, and actual evidence identities', () => {
  const registry = createEvidenceRegistry({ papers: [
    { paperId: 'doc-a', documentKey: 'native-library:doc-a', title: 'A' },
    { id: 'doc-b', title: 'B' },
  ] });
  assert.equal(registry.resolvePaperRef('P1').documentKey, 'native-library:doc-a');
  assert.equal(registry.resolvePaperRef('doc-a').paperRef, 'P1');
  assert.equal(registry.resolvePaperRef('native-library:doc-a').paperRef, 'P1');
  assert.equal(registry.resolvePaperRef('P2').paperId, 'doc-b');
  assert.equal(registry.registerPaper({ paperId: 'doc-a', title: 'Updated' }).paperRef, 'P1');
  assert.equal(registry.resolvePaperRef('P1').documentKey, 'native-library:doc-a');
  registry.registerEvidence(chunk({ documentKey: 'doc-c' }));
  assert.equal(registry.resolvePaperRef('doc-c').paperRef, 'P3');
  assert.equal(registry.resolvePaperRef('P999'), null);
});

test('standalone and Zotero keys remain distinct from bare and native library identities', () => {
  const registry = createEvidenceRegistry();
  for (const documentKey of ['doc-a', 'native-library:doc-a', 'standalone:doc-a', 'zotero-local:doc-a']) {
    registry.registerEvidence(chunk({ documentKey }));
  }
  assert.equal(registry.listCitations().length, 3);
  assert.equal(canonicalDocumentKey(' native-library:doc-a '), 'doc-a');
  assert.equal(canonicalDocumentKey('zotero-local:doc-a'), 'zotero-local:doc-a');
});

test('auxiliary metadata never receives an S ID or consumes budget', () => {
  const registry = createEvidenceRegistry();
  for (const evidence of [
    { title: 'Outline', level: 1 }, { paperId: 'doc-a', title: 'Paper' },
    { seq: 18, title: 'Ref' }, chunk({ chunkId: null }), chunk({ sourceType: 'note' }),
  ]) assert.equal(registry.register(evidence).error, 'INVALID_EVIDENCE');
  assert.deepEqual(registry.listCitations(), []);
  assert.equal(registry.getBudget().usedEvidenceTokens, 0);
  const citation = registry.registerEvidence(chunk()).citation;
  assert.equal(citation.id, 'cite:1');
  assert.equal(citation.label, '1');
  assert.equal(citation.pageIndex, 0);
  assert.equal(citation.paperId, 'doc-a');
  assert.equal(citation.previewText, '真实分块');
});

test('default budget is 16,000; remaining context uses 60%; explicit override and zero are enforced', () => {
  assert.equal(createEvidenceRegistry().getBudget().maxEvidenceTokens, 16_000);
  assert.equal(createEvidenceRegistry({ contextWindow: 10_000, usedContextTokens: 2000, reservedOutputTokens: 1000 })
    .getBudget().maxEvidenceTokens, 4200);
  assert.equal(createEvidenceRegistry({ contextWindow: 10_000, remainingContextTokens: 3000 })
    .getBudget().maxEvidenceTokens, 1800);
  assert.equal(createEvidenceRegistry({ contextWindow: 100, usedContextTokens: 500 })
    .getBudget().maxEvidenceTokens, 0);
  const registry = createEvidenceRegistry({ maxEvidenceTokens: 4 });
  registry.registerEvidence(chunk());
  assert.equal(registry.getBudget().usedEvidenceTokens, 4);
  assert.equal(registry.registerEvidence(chunk({ chunkId: 'a2' })).error, 'EVIDENCE_BUDGET_EXCEEDED');
  assert.equal(registry.registerEvidence(chunk()).alreadySeen, true);
  assert.deepEqual(registry.listCitations().map((citation) => citation.id), ['cite:1']);
  assert.equal(createEvidenceRegistry({ maxEvidenceTokens: 0 }).registerEvidence(chunk()).error, 'EVIDENCE_BUDGET_EXCEEDED');
});

test('seeds count toward budget; repeated citations and defensive copies do not mutate accounting or identity', () => {
  const registry = createEvidenceRegistry({ maxEvidenceTokens: 12, seedCitations: [chunk()] });
  registry.registerEvidence(chunk({ documentKey: 'doc-a', text: 'x'.repeat(10_000) }));
  assert.equal(registry.getBudget().usedEvidenceTokens, 4);
  registry.listCitations()[0].documentKey = 'bad';
  registry.getByCitationId('S1').chunkId = 'bad';
  assert.equal(registry.getByCitationId('S1').documentKey, 'native-library:doc-a');
  assert.equal(registry.getByCitationId('S1').chunkId, 'a1');
  registry.resolvePaperRef('P1').paperId = 'bad';
  assert.equal(registry.resolvePaperRef('P1').paperId, 'doc-a');
});

test('token trimming and query cleaning follow mixed-language and C7 conventions', () => {
  assert.equal(estimateTokens('中文abc'), 3);
  assert.equal(trimToTokens('中文abc', 2), '中文');
  assert.equal(trimToTokens('abcdef', 1), 'abc');
  assert.equal(trimToTokens('text', 0), '');
  assert.equal(cleanQuery('  ﬁnite\u200b element  '), 'finite element');
  assert.equal(cleanQuery('space- time'), 'space-time');
});
