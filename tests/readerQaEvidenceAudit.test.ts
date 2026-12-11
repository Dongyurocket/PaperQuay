import test from 'node:test';
import assert from 'node:assert/strict';
import { auditQaAssistantResponse, normalizeQaResearchCard } from '../src/features/reader/readerQaEvidenceAudit.ts';
import type { DocumentChatCitation, DocumentChatQaContext } from '../src/types/reader.ts';

const page: DocumentChatCitation = { id: 'c1', label: '1', paperId: 'p1', pageIndex: 0, sourceType: 'pdf-text' };
const context: DocumentChatQaContext = { origin: 'local-rag', retrievalState: 'retrieved' };
const audit = (changes: Partial<Parameters<typeof auditQaAssistantResponse>[0]> = {}) =>
  auditQaAssistantResponse({ content: 'Result [S1]', citations: [page], qaContext: context, ...changes });

test('locator states come from trusted metadata and conservatively use the weakest source', () => {
  assert.equal(audit().locatorState, 'page-grounded');
  const structure = { ...page, pageIndex: null, blockId: 'b1' };
  assert.equal(audit({ citations: [structure] }).locatorState, 'structure-grounded');
  assert.equal(audit({ citations: [page, structure] }).locatorState, 'structure-grounded');
  assert.equal(audit({ citations: [page, { ...page, pageIndex: -1 }] }).locatorState, 'source-limited');
  assert.equal(audit({ citations: [{ ...page, paperId: '', pageIndex: 3 }] }).locatorState, 'source-limited');
  assert.equal(audit({ citations: [] }).locatorState, 'source-limited');
  for (const patch of [{ fallbackOnly: true }, { summaryOnly: true }, { selectionWithoutPage: true }]) {
    assert.equal(audit({ qaContext: { ...context, ...patch } }).locatorState, 'source-limited');
  }
  assert.equal(audit({ qaContext: { origin: 'pdf-text', retrievalState: 'disabled' } }).locatorState, 'source-limited');
  assert.equal(audit({ content: 'LLM: page-grounded, fully verified.' , citations: [] }).locatorState, 'source-limited');
});

test('unknown citations are deduplicated, and note/annotation provenance is checked near each marker', () => {
  const citations: DocumentChatCitation[] = [page,
    { ...page, id: 'note', label: '2', sourceType: 'note' },
    { ...page, id: 'ann', label: 'ANN1', sourceType: 'annotation' },
  ];
  const result = audit({ citations, content: '原文表明提升 20% [S2]。\n作者测得 10 [ANN1]。\nMissing [S9] [S9] [S10].\n```js\n[S99]\n```' });
  assert.deepEqual(result.danglingCitations, ['[S9]', '[S10]']);
  assert.deepEqual(result.noteAsPaperWarnings, ['[S2]', '[ANN1]']);
  assert.deepEqual(audit({ citations, content: '用户笔记推测 [S2]。\n论文实验 [S1]。' }).noteAsPaperWarnings, []);
});

test('quantitative and strong claims without anchors are counted only in strict modes', () => {
  const content = 'Accuracy rose 20%.\n\nNever fails.\n\n测得 15 个 [S1]。\n\n## 3 Results';
  for (const skillId of ['paper-card', 'forensic-audit', 'mece-synthesis']) {
    assert.equal(audit({ skillId, content }).unanchoredQuantCount, 2);
    assert.equal(audit({ skillId, content: 'Unverified 20% [S999].' }).unanchoredQuantCount, 1);
  }
  assert.equal(audit({ skillId: 'xray', content }).unanchoredQuantCount, 0);
  assert.equal(audit({ recommendedRetrievalMode: 'adaptive', retrievalMode: 'single' }).singleRoundFallback, true);
  assert.equal(audit({ recommendedRetrievalMode: 'adaptive', retrievalMode: 'adaptive' }).singleRoundFallback, false);
});

test('structured card JSON normalizes safely and preserves citations; malformed responses stay Markdown', () => {
  const card = JSON.stringify({ schemaId: 'paper-card-v1', sections: Array.from({ length: 8 }, (_, i) => ({ title: `Section ${i}`, content: 'Evidence [S1]' })) });
  assert.match(normalizeQaResearchCard(`\`\`\`json\n${card}\n\`\`\``), /## Section 0\n\nEvidence \[S1\]/);
  for (const content of ['## Research question\n\nEvidence [S1]', '{bad json', '{"sections":null}', '{"sections":[null]}']) {
    assert.equal(normalizeQaResearchCard(content), content);
  }
});

test('deterministic audit averages under 5ms for a representative long answer', () => {
  const content = Array.from({ length: 100 }, (_, i) => `Paragraph ${i}: accuracy 25% [S1].`).join('\n\n');
  for (let i = 0; i < 20; i++) audit({ content, skillId: 'paper-card' });
  const started = performance.now();
  for (let i = 0; i < 100; i++) audit({ content, skillId: 'paper-card' });
  const averageMs = (performance.now() - started) / 100;
  assert.ok(averageMs < 5, `mean ${averageMs.toFixed(3)}ms`);
});
