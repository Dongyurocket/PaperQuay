import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
const { runAdaptiveQaLoop } = require('../electron/backend/qaAgenticLoop.cjs');
const { canonicalPaperId } = require('../src/shared/paperIdentity.cjs');

import { readFileSync } from 'node:fs';
import { buildAdaptiveRetrievalOptions } from '../src/features/reader/adaptiveQaPayload.ts';
import type { LiteraturePaper } from '../src/types/library';

function makePaper(id: string, title: string): LiteraturePaper {
  return {
    id,
    title,
    authors: [{ name: 'Ada Lovelace' }],
    year: '2025',
    venue: 'Journal',
    doi: '',
    abstractText: '',
    tags: [],
    categoryIds: [],
    attachments: [],
    notesCount: 0,
    favorite: false,
    readStatus: 'unread',
    ragEnabled: true,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as LiteraturePaper;
}

test('B1: buildAdaptiveRetrievalOptions forwards allowedPaperIds and filters scopePapers in selected mode', () => {
  const candidates = [
    makePaper('paper-a', 'Alpha Paper'),
    makePaper('paper-b', 'Beta Paper'),
    makePaper('paper-c', 'Gamma Paper'),
  ];

  const payload = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'selected',
    currentDocumentKey: 'native-library:paper-a',
    selectedPaperIds: ['native-library:paper-a', 'paper-b'],
    notePaperCandidates: candidates,
    embedding: { baseUrl: 'https://embed.test', apiKey: 'k', model: 'text-embedding-3-small' },
    seedCitations: [],
  });

  assert.equal(payload.scopeMode, 'selected');
  assert.deepEqual(payload.allowedPaperIds, ['paper-a', 'paper-b']);
  assert.deepEqual(
    (payload.scopePapers ?? []).map((paper) => canonicalPaperId(paper.id)),
    ['paper-a', 'paper-b'],
  );
});

test('B1: adaptive multi-round QA selected mode enforces 2 selected papers across list/search/read and denies unselected', async () => {
  const candidates = [
    makePaper('paper-a', 'Alpha Propulsion'),
    makePaper('paper-b', 'Beta Acoustics'),
    makePaper('paper-c', 'Gamma Secret'),
  ];

  const adaptive = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'selected',
    currentDocumentKey: 'native-library:paper-a',
    selectedPaperIds: ['native-library:paper-a', 'paper-b'],
    notePaperCandidates: candidates,
    embedding: { baseUrl: '', apiKey: '', model: '' },
    seedCitations: [],
  });

  const chunksByDoc: Record<string, Array<Record<string, unknown>>> = {
    'native-library:paper-a': [
      {
        documentKey: 'native-library:paper-a',
        sourceType: 'mineru-markdown',
        chunkId: 'a-c1',
        pageIndex: 0,
        text: 'Alpha hover thrust reaches 120 N.',
        sectionPath: '1. Hover',
        channels: ['keyword'],
      },
    ],
    'paper-b': [
      {
        documentKey: 'paper-b',
        sourceType: 'mineru-markdown',
        chunkId: 'b-c1',
        pageIndex: 1,
        text: 'Beta broadband noise drops by 4 dB.',
        sectionPath: '2. Noise',
        channels: ['keyword'],
      },
    ],
    'paper-c': [
      {
        documentKey: 'paper-c',
        sourceType: 'mineru-markdown',
        chunkId: 'c-c1',
        pageIndex: 0,
        text: 'Gamma unselected confidential text.',
        sectionPath: '1. Secret',
        channels: ['keyword'],
      },
    ],
  };

  const ragStore = {
    retrieveKeywordChunks(request: { documentKeys?: string[] }) {
      const allowed = new Set((request.documentKeys ?? []).map((key) => canonicalPaperId(key)));
      return Object.values(chunksByDoc)
        .flat()
        .filter((row) => allowed.size === 0 || allowed.has(canonicalPaperId(row.documentKey)));
    },
    readDocumentPages(request: { documentKey: string; pageStart: number; pageEnd: number }) {
      const target = canonicalPaperId(request.documentKey);
      const slices = Object.values(chunksByDoc)
        .flat()
        .filter((row) => canonicalPaperId(row.documentKey) === target)
        .filter((row) => Number(row.pageIndex) >= request.pageStart - 1 && Number(row.pageIndex) <= request.pageEnd - 1);
      return { slices, pageStart: request.pageStart, pageEnd: request.pageEnd, truncated: false };
    },
    listIndexStatuses() {
      return [
        { documentKey: 'native-library:paper-a', sourceType: 'mineru-markdown', status: 'ready' },
        { documentKey: 'paper-b', sourceType: 'mineru-markdown', status: 'ready' },
        { documentKey: 'paper-c', sourceType: 'mineru-markdown', status: 'ready' },
      ];
    },
  };

  const toolbox = createQaRetrievalToolbox({
    ...adaptive,
    ragStore,
    papers: adaptive.scopePapers,
  });

  // 1. list_scope_papers returns ONLY the 2 selected papers.
  const listed = await toolbox.execute('list_scope_papers', {});
  assert.equal(listed.error, undefined);
  assert.deepEqual(
    listed.papers.map((item: { paperId: string }) => item.paperId).sort(),
    ['paper-a', 'paper-b'],
  );

  // 2. search_evidence hits selected papers and never leaks paper-c.
  const searched = await toolbox.execute('search_evidence', { query: 'noise thrust', mode: 'keyword' });
  assert.equal(searched.error, undefined);
  assert.equal(searched.evidence.length, 2);
  assert.ok(searched.evidence.every((item: { documentKey: string }) => canonicalPaperId(item.documentKey) !== 'paper-c'));

  // 3. read_paper_pages succeeds for selected paper (both bare and native-library: prefix).
  const pageA = await toolbox.execute('read_paper_pages', { paperRef: 'paper-a', pageStart: 1, pageEnd: 1 });
  assert.equal(pageA.error, undefined);
  assert.equal(pageA.evidence.length, 1);
  assert.match(String(pageA.evidence[0].text ?? pageA.evidence[0].snippetPreview ?? ''), /120 N/);

  const pageB = await toolbox.execute('read_paper_pages', { paperRef: 'native-library:paper-b', pageStart: 2, pageEnd: 2 });
  assert.equal(pageB.error, undefined);
  assert.equal(pageB.evidence.length, 1);
  assert.match(String(pageB.evidence[0].text ?? pageB.evidence[0].snippetPreview ?? ''), /4 dB/);

  // 4. Unselected paper-c returns SCOPE_DENIED on search & read.
  const deniedSearch = await toolbox.execute('search_evidence', { query: 'secret', mode: 'keyword', paperRefs: ['paper-c'] });
  assert.equal(deniedSearch.error, 'SCOPE_DENIED');

  const deniedRead = await toolbox.execute('read_paper_pages', { paperRef: 'paper-c', pageStart: 1, pageEnd: 1 });
  assert.equal(deniedRead.error, 'SCOPE_DENIED');

  // 5. End-to-end through runAdaptiveQaLoop verifies allowedPaperIds flows without manual toolbox override.
  let roundCall = 0;
  let round2ToolContent = '';
  const result = await runAdaptiveQaLoop({
    options: {
      baseUrl: 'https://llm.test/v1',
      apiKey: 'k',
      model: 'm',
      title: 'Alpha Propulsion',
      blocks: [],
      messages: [{ role: 'user', content: 'Compare Alpha and Beta' }],
      adaptiveRetrieval: adaptive,
    },
    context: { ragStore },
    deps: {
      openAiChat: async (_opts: unknown, messages: Array<{ role: string; content: string }>) => {
        const toolMsg = messages.find((msg) => msg.role === 'tool');
        if (toolMsg) round2ToolContent = toolMsg.content;
        return new Response('ok', { status: 200 });
      },
      readOpenAiStreamResponse: async (_res: unknown, _opts: unknown, handlers: { onToolCallDelta?: () => void; onTextDelta?: (t: string) => void }) => {
        roundCall += 1;
        if (roundCall === 1) {
          handlers.onToolCallDelta?.();
          return {
            choices: [{
              message: {
                tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'list_scope_papers', arguments: '{}' } }],
              },
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          };
        }
        handlers.onTextDelta?.('Alpha and Beta compared.');
        return {
          choices: [{ message: { content: 'Alpha and Beta compared.' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        };
      },
    },
  });

  assert.equal(result.answer, 'Alpha and Beta compared.');
  assert.equal(result.retrievalTrace.steps.length, 1);
  assert.equal(result.retrievalTrace.steps[0].tool, 'list_scope_papers');
  assert.equal(result.retrievalTrace.steps[0].status, 'done');
  assert.equal(result.retrievalTrace.steps[0].error, undefined);
  const listedInLoop = JSON.parse(round2ToolContent);
  assert.deepEqual(
    listedInLoop.papers.map((item: { paperId: string }) => item.paperId).sort(),
    ['paper-a', 'paper-b'],
  );

  // 6. Verify renderer hook wires buildAdaptiveRetrievalOptions with qaScopePaperIds.
  const hookSource = readFileSync(new URL('../src/features/reader/hooks/useQaStreaming.ts', import.meta.url), 'utf8');
  assert.match(hookSource, /buildAdaptiveRetrievalOptions\(\{[\s\S]*?selectedPaperIds:\s*qaScopePaperIds/);
});
