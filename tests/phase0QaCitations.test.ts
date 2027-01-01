import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  enhanceHtmlFragmentForSandbox,
  findCitationByHref,
  formatCitationBracketLabel,
  formatCitationDisplayId,
  injectCitationLinks,
  replaceCitationsWithNoteAnchorLinks,
  selectCitationCapsules,
} from '../src/features/reader/readerQaCitations.ts';
import { buildQaNoteContent } from '../src/features/reader/readerQaNote.ts';
import { attachmentSource, matchesAttachment } from '../src/features/reader/readerAttachments.ts';
import type { QaRequestAttachmentSnapshot } from '../src/features/reader/hooks/qaHookHelpers.ts';
import type { DocumentChatCitation, DocumentChatMessage, PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const { createEvidenceRegistry } = require('../electron/backend/qaEvidenceRegistry.cjs');
const { buildAnchorsFromQaCitations } = require('../src/shared/noteAnchorBlocks.cjs');
const { createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');

async function loadBundledTs<T>(entryPoint: string): Promise<T> {
  const { build, stop } = await import('esbuild');
  try {
    const bundled = await build({
      entryPoints: [entryPoint],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
      external: ['react', 'katex', 'lucide-react', '@tiptap/*', 'pdfjs-dist', 'pdfjs-dist/*'],
      plugins: [{
        name: 'stub-vite-url-assets',
        setup(builder) {
          builder.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'url-stub' }));
          builder.onLoad({ filter: /.*/, namespace: 'url-stub' }, () => ({ loader: 'js', contents: 'export default "";' }));
        },
      }],
    });
    const mod = { exports: {} as T };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(
      (id: string) => {
        if (id === 'react') {
          return {
            useCallback: (fn: unknown) => fn,
            useEffect: () => {},
            useRef: (v: unknown) => ({ current: v }),
            useState: (v: unknown) => [v, () => {}],
          };
        }
        if (id === 'pdfjs-dist' || id.startsWith('pdfjs-dist/')) {
          return { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({}) }) };
        }
        return require(id);
      },
      mod,
      mod.exports,
    );
    return mod.exports;
  } finally {
    await stop();
  }
}

function makeDocument(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    source: 'native-library',
    workspaceId: 'native-library:paper-a',
    itemKey: 'paper-a',
    title: 'Paper A',
    primaryAttachmentId: 'att-v2',
    activeAttachmentId: undefined,
    sourceRevision: 2,
    localPdfPath: 'C:/library/paper-a-v2.pdf',
    pdfVariants: [
      {
        attachmentId: 'att-v1',
        path: 'C:/library/paper-a-v1.pdf',
        role: 'Version',
        name: 'v1.pdf',
        contentHash: 'hash-v1',
      },
      {
        attachmentId: 'att-v2',
        path: 'C:/library/paper-a-v2.pdf',
        role: 'Original',
        name: 'v2.pdf',
        contentHash: 'hash-v2',
      },
    ],
    ...overrides,
  } as WorkspaceItem;
}

test('B-P0-1a: immutable request-time attachment snapshot grounds sourceRevision >= 1 adaptive citations and rejects historical mismatches', async () => {
  const { enrichCitationsWithRequestAttachmentSnapshot } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/qaHookHelpers.ts')
  >('src/features/reader/hooks/qaHookHelpers.ts');
  const { resolveQaCitationJumpAction } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/useQaCitations.ts')
  >('src/features/reader/hooks/useQaCitations.ts');
  const doc = makeDocument();
  const snapshot: QaRequestAttachmentSnapshot = Object.freeze({
    ...attachmentSource(doc),
    paperId: doc.itemKey,
    scopeMode: 'current',
  });
  assert.equal(snapshot.attachmentId, 'att-v2');
  assert.equal(snapshot.sourceRevision, 2);
  assert.equal(snapshot.contentHash, 'hash-v2');

  // 1. Seed citations get enriched before entering adaptive QA.
  const rawSeed: DocumentChatCitation[] = [
    {
      id: 'cite:1',
      label: '1',
      documentKey: 'native-library:paper-a',
      paperId: 'paper-a',
      sourceType: 'mineru-markdown',
      chunkId: 'chunk-seed-1',
      pageIndex: 3,
      blockId: 'page-4-block-2',
      previewText: 'Seed evidence text',
    },
  ];
  const enrichedSeed = enrichCitationsWithRequestAttachmentSnapshot(rawSeed, snapshot);
  assert.equal(enrichedSeed[0].attachmentId, 'att-v2');
  assert.equal(enrichedSeed[0].sourceRevision, 2);
  assert.equal(enrichedSeed[0].contentHash, 'hash-v2');

  // 2. Evidence registry preserves seed provenance and inherits it for same-paper tool chunks.
  const registry = createEvidenceRegistry({
    seedCitations: enrichedSeed,
    papers: [
      {
        id: 'paper-b',
        documentKey: 'native-library:paper-b',
        title: 'Paper B',
        primaryAttachmentId: 'att-b1',
        sourceRevision: 1,
        attachments: [{ id: 'att-b1', contentHash: 'hash-b1' }],
      },
    ],
  });
  const seedOut = registry.listCitations()[0];
  assert.equal(seedOut.attachmentId, 'att-v2');
  assert.equal(seedOut.sourceRevision, 2);
  assert.equal(seedOut.contentHash, 'hash-v2');

  const toolPaperA = registry.registerEvidence({
    documentKey: 'native-library:paper-a',
    sourceType: 'mineru-markdown',
    chunkId: 'chunk-tool-2',
    pageIndex: 5,
    blockId: 'page-6-block-1',
    text: 'Tool-discovered evidence from Paper A',
  });
  assert.equal(toolPaperA.citation.attachmentId, 'att-v2');
  assert.equal(toolPaperA.citation.sourceRevision, 2);
  assert.equal(toolPaperA.citation.contentHash, 'hash-v2');

  const toolPaperB = registry.registerEvidence({
    documentKey: 'native-library:paper-b',
    sourceType: 'pdf-text',
    chunkId: 'chunk-b-1',
    pageIndex: 1,
    text: 'Tool-discovered evidence from Paper B',
  });
  assert.equal(toolPaperB.citation.attachmentId, 'att-b1');
  assert.equal(toolPaperB.citation.sourceRevision, 1);
  assert.equal(toolPaperB.citation.contentHash, 'hash-b1');

  // 3. Clicking the grounded adaptive citation on sourceRevision >= 1 resolves to focus-block.
  const block = { blockId: 'page-6-block-1', pageIndex: 5, type: 'text' } as PositionedMineruBlock;
  assert.equal(matchesAttachment(doc, toolPaperA.citation), true);
  const action = resolveQaCitationJumpAction(toolPaperA.citation, {
    currentDocument: doc,
    pdfPageCount: 20,
    resolveBlockById: (id) => (id === block.blockId ? block : null),
    resolveBlocksOnPage: () => [],
  });
  assert.deepEqual(action, { kind: 'focus-block', block });

  // 4. Historical ungrounded citation on sourceRevision >= 1 is STILL strictly rejected.
  const historicalCitation: DocumentChatCitation = {
    id: 'cite:old',
    label: '9',
    paperId: 'paper-a',
    sourceType: 'pdf-text',
    pageIndex: 2,
  };
  assert.equal(matchesAttachment(doc, historicalCitation), false);
  const rejected = resolveQaCitationJumpAction(historicalCitation, {
    currentDocument: doc,
    pdfPageCount: 20,
    resolveBlockById: () => null,
    resolveBlocksOnPage: () => [],
  });
  assert.deepEqual(rejected, { kind: 'mismatch-attachment', openInNewTab: false });
});

test('B-P0-1a: streaming citation enrichment isolates cross-paper, historical, and note citations', async () => {
  const { createQaAdaptiveStreamTracker } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/qaHookHelpers.ts')
  >('src/features/reader/hooks/qaHookHelpers.ts');
  const snapshot: QaRequestAttachmentSnapshot = Object.freeze({
    paperId: 'paper-a',
    attachmentId: 'att-v2',
    sourceRevision: 2,
    contentHash: 'hash-v2',
    scopeMode: 'selected',
  });

  const incoming: DocumentChatCitation[] = [
    // Eligible: same paper, unset attachmentId/sourceRevision
    { id: 'c1', label: '1', paperId: 'paper-a', sourceType: 'pdf-text', pageIndex: 1 },
    // Cross-paper: must NEVER inherit paper-a attachment
    { id: 'c2', label: '2', paperId: 'paper-b', sourceType: 'pdf-text', pageIndex: 2 },
    // Historical conflicting attachmentId: must NEVER be overwritten
    { id: 'c3', label: '3', paperId: 'paper-a', sourceType: 'pdf-text', pageIndex: 3, attachmentId: 'att-v1' },
    // Historical conflicting sourceRevision: must NEVER be overwritten
    { id: 'c4', label: '4', paperId: 'paper-a', sourceType: 'pdf-text', pageIndex: 4, sourceRevision: 1 },
    // Historical conflicting contentHash: must NEVER be overwritten
    { id: 'c5', label: '5', paperId: 'paper-a', sourceType: 'pdf-text', pageIndex: 5, contentHash: 'hash-v1' },
    // Unknown paperId in non-current scope: must NEVER inherit paper-a attachment
    { id: 'c6', label: '6', sourceType: 'pdf-text', pageIndex: 6 },
    // Note citation: must NEVER be stamped with PDF attachmentId
    { id: 'note-cite:1', label: 'N1', noteId: 'note-1', paperId: 'paper-a', sourceType: 'note', pageIndex: null },
  ];

  let assistantMessage: DocumentChatMessage = {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    createdAt: 1,
  };
  const tracker = createQaAdaptiveStreamTracker({
    sessionId: 'sess-1',
    messageId: 'msg-1',
    fallbackQaContext: { origin: 'local-rag', scopeMode: 'selected', retrievalState: 'retrieved' } as never,
    defaultMaxRounds: 4,
    requestAttachmentSnapshot: snapshot,
    isRequestCurrent: () => true,
    getAssistantMessage: () => assistantMessage,
    setAssistantMessage: (next) => {
      assistantMessage = next;
    },
    resetStreamedAnswer: () => undefined,
  });

  tracker.onCitationsSnapshot(incoming);
  const out = assistantMessage.citations ?? [];
  assert.equal(out[0].attachmentId, 'att-v2');
  assert.equal(out[0].sourceRevision, 2);
  assert.equal(out[0].contentHash, 'hash-v2');

  assert.equal(out[1].attachmentId, undefined, 'cross-paper citation must stay clean');
  assert.equal(out[2].attachmentId, 'att-v1', 'conflicting attachmentId must not be overwritten');
  assert.equal(out[3].attachmentId, undefined, 'conflicting sourceRevision must not be stamped');
  assert.equal(out[3].sourceRevision, 1);
  assert.equal(out[4].attachmentId, undefined, 'conflicting contentHash must not be stamped');
  assert.equal(out[4].contentHash, 'hash-v1');
  assert.equal(out[5].attachmentId, undefined, 'unowned citation in selected scope must not be stamped');
  assert.equal(out[6].attachmentId, undefined, 'note citation must not be stamped with PDF attachment');
});

test('B-P0-1a: full 7-chain closure for [N1] and [ANN1] formatting, markdown, HTML, click-to-jump, persistence, and save-to-note', async () => {
  const { resolveQaCitationJumpAction } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/useQaCitations.ts')
  >('src/features/reader/hooks/useQaCitations.ts');
  // 1. Display bracket helper
  assert.equal(formatCitationBracketLabel('1'), '[S1]');
  assert.equal(formatCitationBracketLabel('S1'), '[S1]');
  assert.equal(formatCitationBracketLabel('N1'), '[N1]');
  assert.equal(formatCitationBracketLabel('n2'), '[N2]');
  assert.equal(formatCitationBracketLabel('ANN1'), '[ANN1]');
  assert.equal(formatCitationBracketLabel('ann3'), '[ANN3]');
  assert.equal(formatCitationDisplayId('N1'), 'N1');
  assert.equal(formatCitationDisplayId('ANN1'), 'ANN1');
  assert.equal(formatCitationDisplayId('1'), 'S1');

  const citations: DocumentChatCitation[] = [
    {
      id: 'cite:1',
      label: '1',
      paperId: 'paper-a',
      sourceType: 'mineru-markdown',
      pageIndex: 2,
      blockId: 'page-3-block-1',
      attachmentId: 'att-v2',
      sourceRevision: 2,
      contentHash: 'hash-v2',
      previewText: 'Original paper evidence',
    },
    {
      id: 'note-cite:1',
      label: 'N1',
      citationId: 'N1',
      noteId: 'note-42',
      title: 'My Reading Note',
      paperId: 'paper-a',
      sourceType: 'note',
      evidenceKind: 'note',
      pageIndex: null,
      previewText: 'User note takeaway',
    },
    {
      id: 'ann-cite:1',
      label: 'ANN1',
      citationId: 'ANN1',
      noteId: 'ann-7',
      ...attachmentSource(makeDocument()),
      title: 'Page 5 Highlight',
      paperId: 'paper-a',
      sourceType: 'annotation',
      evidenceKind: 'annotation',
      pageIndex: 4,
      previewText: 'Highlighted formula on page 5',
    },
  ];

  // 2. Markdown parsing & capsule prioritization
  const md = 'Paper [S1], grouped [S1, N1, ANN1], and standalone [N1] / [ANN1]. Keep `code[N1]` and $x_[ANN1]$ literal.';
  const linked = injectCitationLinks(md, citations);
  assert.match(linked, /\[1\]\(#cite-1\)/);
  assert.match(linked, /\[N1\]\(#cite-N1\)/);
  assert.match(linked, /\[ANN1\]\(#cite-ANN1\)/);
  assert.ok(linked.includes('`code[N1]`'));
  assert.ok(linked.includes('$x_[ANN1]$'));
  assert.equal(findCitationByHref('#cite-N1', citations)?.noteId, 'note-42');
  assert.equal(findCitationByHref('#cite-ANN1', citations)?.noteId, 'ann-7');
  assert.equal(selectCitationCapsules(citations, 'Confirmed by [N1] and [ANN1].').visible.length, 3);

  // 3. HTML sandbox answers
  const html = '<p>Evidence [S1, N1, ANN1] and [N1] plus [ANN1].</p><code>raw[N1]</code>';
  const enhanced = enhanceHtmlFragmentForSandbox(html, { citations });
  assert.match(enhanced, /data-pq-cite="1" title="Source S1">1<\/button>/);
  assert.match(enhanced, /data-pq-cite="N1" title="Source N1">N1<\/button>/);
  assert.match(enhanced, /data-pq-cite="ANN1" title="Source ANN1">ANN1<\/button>/);
  assert.ok(!enhanced.includes('Source SN1'));
  assert.ok(!enhanced.includes('Source SANN1'));
  assert.match(enhanced, /<code>raw\[N1\]<\/code>/);

  // 4. Click-to-jump branching (never fails with not-found)
  const doc = makeDocument();
  const noteAction = resolveQaCitationJumpAction(citations[1], {
    currentDocument: doc,
    notes: [{ id: 'note-42', title: 'My Reading Note' } as never],
    pdfPageCount: 20,
    resolveBlockById: () => null,
    resolveBlocksOnPage: () => [],
  });
  assert.equal(noteAction.kind, 'open-note');
  if (noteAction.kind === 'open-note') {
    assert.equal(noteAction.noteId, 'note-42');
    assert.equal(noteAction.noteTitle, 'My Reading Note');
    assert.equal(noteAction.pageIndex, null);
  }

  const annAction = resolveQaCitationJumpAction(citations[2], {
    currentDocument: doc,
    pdfPageCount: 20,
    resolveBlockById: () => null,
    resolveBlocksOnPage: () => [],
  });
  assert.equal(annAction.kind, 'focus-annotation');
  if (annAction.kind === 'focus-annotation') {
    assert.equal(annAction.noteId, 'ann-7');
    assert.equal(annAction.pageIndex, 4);
    assert.equal(annAction.highlightTarget?.pageIndex, 4);
  }

  // 5. Save-to-note link replacement for [S1], [N1], [ANN1]
  const replaced = replaceCitationsWithNoteAnchorLinks(
    'See [S1, ANN1] and [N1] plus `code[ANN1]`.',
    new Map([
      ['1', { id: 'qa:m:0', label: 'P3' }],
      ['ANN1', { id: 'qa:m:2', label: 'P5' }],
      ['N1', { id: 'qa:m:1', label: 'P2' }],
    ]),
  );
  assert.equal(
    replaced,
    'See [P3](paperquay://anchor/qa:m:0) [P5](paperquay://anchor/qa:m:2) and [P2](paperquay://anchor/qa:m:1) plus `code[ANN1]`.',
  );

  // 6. Persistence in SQLite qaSessionStore
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-phase0-qa-'));
  let qaStore: ReturnType<typeof createQaSessionStore> | null = null;
  try {
    const dbPath = path.join(dir, 'library.sqlite');
    qaStore = createQaSessionStore({ databasePath: dbPath });
    qaStore.upsertSession({
      id: 'sess-phase0',
      scopeType: 'paper',
      workspaceId: 'native-library:paper-a',
      title: 'Phase 0 citations',
      createdAt: 100,
      updatedAt: 200,
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          content: 'Summary [S1] [N1] [ANN1]',
          createdAt: 100,
          citations,
        },
      ],
    });
    qaStore.close();
    qaStore = createQaSessionStore({ databasePath: dbPath });
    const reloaded = qaStore.getSession('sess-phase0');
    const savedCitations = reloaded.messages[0].citations;
    assert.equal(savedCitations.length, 3);
    assert.equal(savedCitations[0].attachmentId, 'att-v2');
    assert.equal(savedCitations[0].sourceRevision, 2);
    assert.equal(savedCitations[0].contentHash, 'hash-v2');
    assert.equal(savedCitations[1].noteId, 'note-42');
    assert.equal(savedCitations[1].sourceType, 'note');
    assert.equal(savedCitations[2].noteId, 'ann-7');
    assert.equal(savedCitations[2].sourceType, 'annotation');
  } finally {
    qaStore?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('B-P0-1b: noteAnchorBlocks never fabricates P1 on pageIndex: null and forwards attachment provenance', () => {
  const citations: DocumentChatCitation[] = [
    // Valid page 1 (pageIndex === 0) with attachment provenance
    {
      id: 'c0',
      label: '1',
      paperId: 'paper-a',
      sourceType: 'pdf-text',
      pageIndex: 0,
      attachmentId: 'att-v2',
      sourceRevision: 2,
      contentHash: 'hash-v2',
      previewText: 'Real page 1 quote',
    },
    // Null pageIndex + no blockId -> MUST stay unlocated, NEVER fabricated as P1
    {
      id: 'c-null',
      label: 'N1',
      noteId: 'note-1',
      paperId: 'paper-a',
      sourceType: 'note',
      pageIndex: null,
      blockId: null,
      previewText: 'Standalone note without page',
    },
    // Empty string pageIndex + no blockId -> MUST stay unlocated, NEVER fabricated as P1
    {
      id: 'c-empty',
      label: '2',
      paperId: 'paper-a',
      sourceType: 'pdf-text',
      pageIndex: '' as unknown as null,
      previewText: 'Empty page string evidence',
    },
    // Null pageIndex WITH blockId -> keeps pageIndex: null and non-P1 label
    {
      id: 'c-block-only',
      label: '3',
      paperId: 'paper-a',
      sourceType: 'mineru-markdown',
      pageIndex: null,
      blockId: 'block-only-3',
      attachmentId: 'att-v2',
      contentHash: 'hash-v2',
      previewText: 'Block-only evidence',
    },
    // Annotation with valid pageIndex -> creates P5 anchor and links [ANN1]
    {
      id: 'ann-cite:1',
      label: 'ANN1',
      noteId: 'ann-1',
      paperId: 'paper-a',
      sourceType: 'annotation',
      pageIndex: 4,
      attachmentId: 'att-v2',
      contentHash: 'hash-v2',
      previewText: 'Annotation on page 5',
    },
  ];

  const builtRaw = buildAnchorsFromQaCitations(citations, {
    paperId: 'paper-a',
    paperTitle: 'Paper A',
    messageId: 'msg-b1b',
    createdAt: 123,
  });

  assert.equal(builtRaw.anchors.length, 3, 'unlocated null/empty-page citations must not create anchors');
  assert.equal(builtRaw.unlocated.length, 2);
  assert.ok(builtRaw.unlocated.some((line: string) => line.includes('N1: Standalone note without page')));
  assert.ok(builtRaw.unlocated.some((line: string) => line.includes('2: Empty page string evidence')));

  // Anchor 0: genuine P1
  assert.equal(builtRaw.anchors[0].pageIndex, 0);
  assert.equal(builtRaw.anchors[0].label, 'P1');
  assert.equal(builtRaw.anchors[0].attachmentId, 'att-v2');
  assert.equal(builtRaw.anchors[0].contentHash, 'hash-v2');
  assert.equal(builtRaw.anchors[0].pdfLocation?.attachmentId, 'att-v2');
  assert.equal(builtRaw.anchors[0].pdfLocation?.contentHash, 'hash-v2');

  // Anchor 1: block-only with pageIndex: null must NOT fabricate pageIndex: 0 / P1
  assert.equal(builtRaw.anchors[1].pageIndex, null);
  assert.equal(builtRaw.anchors[1].label, '3');
  assert.equal(builtRaw.anchors[1].blockId, 'block-only-3');
  assert.equal(builtRaw.anchors[1].attachmentId, 'att-v2');
  assert.equal(builtRaw.anchors[1].contentHash, 'hash-v2');

  // Anchor 2: ANN1 on page 5
  assert.equal(builtRaw.anchors[2].pageIndex, 4);
  assert.equal(builtRaw.anchors[2].label, 'P5');
  assert.equal(builtRaw.anchorByCitationLabel.get('ANN1')?.label, 'P5');

  // Verify buildQaNoteContent links [S1] and [ANN1], leaves [N1] unlocated without fabricating P1
  const qaNote = buildQaNoteContent({
    content: 'Result [S1], note [N1], annotation [ANN1].',
    citations,
    paperId: 'paper-a',
    paperTitle: 'Paper A',
    messageId: 'msg-b1b',
    createdAt: 123,
  });
  assert.equal(qaNote.anchors.length, 3);
  assert.match(qaNote.content, /## Sources without a location/);
  assert.match(qaNote.content, /N1: Standalone note without page/);
  const jsonText = JSON.stringify(qaNote.contentJson);
  assert.match(jsonText, /"anchorId":"qa:msg-b1b:0"/);
  assert.match(jsonText, /"anchorId":"qa:msg-b1b:4"/);
  assert.ok(!jsonText.includes('"anchorId":"qa:msg-b1b:1"'));

  // Verify attachmentId/contentHash survive SQLite noteStore round-trip inside pdfLocation
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-phase0-note-'));
  let noteStore: ReturnType<typeof createNoteStore> | null = null;
  try {
    const dbPath = path.join(dir, 'notes.sqlite');
    noteStore = createNoteStore({ notesDatabasePath: dbPath });
    const created = noteStore.createNote({
      paperId: 'paper-a',
      type: 'ai-chat',
      title: 'QA Note Provenance',
      content: qaNote.content,
      contentJson: qaNote.contentJson,
      anchors: qaNote.anchors,
    });
    noteStore.close();
    noteStore = createNoteStore({ notesDatabasePath: dbPath });
    const saved = noteStore.getNote({ id: created.id });
    assert.equal(saved.anchors[0].pdfLocation?.attachmentId, 'att-v2');
    assert.equal(saved.anchors[0].pdfLocation?.contentHash, 'hash-v2');
    assert.equal(saved.anchors[0].pdfLocation?.sourceRevision, 2);
    assert.equal(saved.anchors[1].pageIndex, undefined);
  } finally {
    noteStore?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('P1-08: SQLite, MCP and QA preserve historical PDF sources and guard note and annotation jumps', async () => {
  const { resolveQaCitationJumpAction } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/qaCitationJump.ts')
  >('src/features/reader/hooks/qaCitationJump.ts');
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
  const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
  const { listAnnotations } = require('../electron/mcp/domains/papers.cjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-qa-source-'));
  const notesDatabasePath = path.join(dir, 'notes.sqlite');
  const paperId = 'paper-a';
  const original = makeDocument({ primaryAttachmentId: 'att-v1', sourceRevision: 0 });
  const source = attachmentSource(original);
  const current = makeDocument();
  let store = createNoteStore({ notesDatabasePath });
  try {
    for (const type of ['standalone', 'highlight']) {
      for (const legacy of [true, false]) {
        const id = type + (legacy ? '-legacy' : '-saved');
        store.createNote({
          id, type, paperId, title: id, content: 'Evidence',
          pdfLocation: { pageNumber: 5, ...(legacy ? {} : source) },
        });
      }
    }
    store.close();
    store = createNoteStore({ notesDatabasePath });
    const saved = store.getNote({ id: 'highlight-saved' });
    const legacy = store.getNote({ id: 'highlight-legacy' });
    const { annotations } = listAnnotations({
      getNotesDb: () => new DatabaseSync(notesDatabasePath, { readOnly: true }),
    }, { paperId });
    const mcp = annotations.find((item: { noteId: string }) => item.noteId === saved.id);
    for (const [key, value] of Object.entries(source)) {
      assert.equal(saved.pdfLocation[key], value);
      assert.equal(mcp[key], value);
      assert.equal(key in legacy.pdfLocation, false);
    }

    async function retrieve(options: object) {
      const box = createQaRetrievalToolbox({ currentDocumentKey: paperId, ...options });
      const result = await box.execute('search_notes_and_annotations', { query: '' });
      assert.equal(result.available, true);
      return box.registry.listNoteCitations() as DocumentChatCitation[];
    }
    const citations = await retrieve({ noteStore: store });
    assert.equal(citations.length, 4);
    const jump = (citation: DocumentChatCitation, currentDocument: WorkspaceItem) =>
      resolveQaCitationJumpAction(citation, {
        currentDocument, resolveBlockById: () => null, resolveBlocksOnPage: () => [],
      });
    for (const citation of citations) {
      const isLegacy = citation.noteId?.endsWith('-legacy');
      const isNote = citation.sourceType === 'note';
      assert.equal(citation.attachmentId, isLegacy ? undefined : source.attachmentId);
      assert.equal(citation.sourceRevision, isLegacy ? undefined : 0);
      assert.equal(citation.contentHash, isLegacy ? undefined : source.contentHash);
      const allowed = jump(citation, original);
      assert.equal(allowed.kind, isNote ? 'open-note' : 'focus-annotation');
      assert.ok('pageIndex' in allowed && allowed.pageIndex === 4);
      for (const doc of [current, makeDocument({ sourceRevision: 0, activeAttachmentId: 'att-v2', primaryAttachmentId: 'att-v1' })]) {
        const blocked = jump(citation, doc);
        if (isNote) {
          assert.equal(blocked.kind, 'open-note');
          assert.equal(blocked.pageIndex, null);
          assert.equal(blocked.highlightTarget, null);
          assert.equal(blocked.sourceVerificationHint, 'check-source-pdf');
        } else {
          assert.equal(blocked.kind, 'mismatch-attachment');
        }
      }
    }

    const snapshots = await retrieve({ notesSnapshot: [
      { ...mcp, paperId },
      { ...saved, id: 'nested' },
      { id: 'anchor', paperId, pageNumber: 5, anchors: JSON.stringify([
        { pageIndex: 2, pdfLocation: attachmentSource(current) },
        { pageIndex: 4, pdfLocation: source },
      ]) },
    ] });
    assert.equal(snapshots.length, 3);
    for (const citation of snapshots) {
      assert.equal(citation.attachmentId, source.attachmentId);
      assert.equal(citation.contentHash, source.contentHash);
      assert.equal(citation.sourceRevision, 0);
    }
    const ann = snapshots.find(item => item.sourceType === 'annotation')!;
    const blockContext = {
      currentDocument: current,
      annotations: [{ id: ann.noteId, blockId: 'block' } as never],
      resolveBlockById: () => ({ pageIndex: 4 } as PositionedMineruBlock),
      resolveBlocksOnPage: () => [],
    };
    const historical = { ...ann, pageIndex: null, attachmentId: undefined, sourceRevision: undefined, contentHash: undefined };
    assert.equal(resolveQaCitationJumpAction(historical, blockContext).kind, 'mismatch-attachment');
    const matched = {
      ...blockContext,
      annotations: [{ id: ann.noteId, blockId: 'block', ...attachmentSource(current) } as never],
    };
    assert.equal(resolveQaCitationJumpAction(historical, matched).kind, 'focus-annotation');
    assert.equal(resolveQaCitationJumpAction(ann, matched).kind, 'mismatch-attachment');
    const changed = { ...ann, ...attachmentSource(current), contentHash: 'old-hash' };
    assert.equal(resolveQaCitationJumpAction(changed, matched).kind, 'mismatch-attachment');
    const changedNote = jump({ ...changed, sourceType: 'note' }, current);
    assert.equal(changedNote.kind, 'open-note');
    assert.equal(changedNote.pageIndex, null);
    assert.equal(changedNote.highlightTarget, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('R3-P1-03: historical citations reject cross-revision anchor stitching, null+1 page coercion, and explicit contentHash mismatch under sourceRevision === 0', async () => {
  const { resolveQaCitationJumpAction } = await loadBundledTs<
    typeof import('../src/features/reader/hooks/qaCitationJump.ts')
  >('src/features/reader/hooks/qaCitationJump.ts');
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');

  const paperId = 'paper-a';
  const docRev2 = makeDocument({
    primaryAttachmentId: 'B',
    sourceRevision: 2,
    pdfVariants: [
      { attachmentId: 'B', path: 'C:/library/paper-a-b.pdf', role: 'Original', name: 'b.pdf', contentHash: 'hashB' },
    ],
  });
  const docRev0NewHash = makeDocument({
    primaryAttachmentId: 'att-v1',
    activeAttachmentId: undefined,
    sourceRevision: 0,
    pdfVariants: [
      { attachmentId: 'att-v1', path: 'C:/library/paper-a-new.pdf', role: 'Original', name: 'new.pdf', contentHash: 'newHash' },
    ],
  });

  async function retrieveSnapshot(notesSnapshot: unknown[]) {
    const box = createQaRetrievalToolbox({ currentDocumentKey: paperId, notesSnapshot });
    const result = await box.execute('search_notes_and_annotations', { query: '' });
    assert.equal(result.available, true);
    return box.registry.listNoteCitations() as DocumentChatCitation[];
  }

  // 1. Note with pageNumber=5, sourceRevision=1 + same-page anchor from revision 2 (B / hashB)
  //    must NOT stitch B/hashB onto revision 1; jump guard blocks PDF jump with check-source-pdf hint.
  const crossRevisionCitations = await retrieveSnapshot([
    {
      id: 'note-rev1-p5',
      paperId,
      pageNumber: 5,
      sourceRevision: 1,
      title: 'Revision 1 Note',
      content: 'Observed on page 5 of revision 1',
      anchors: JSON.stringify([
        { pageIndex: 4, attachmentId: 'B', contentHash: 'hashB', sourceRevision: 2 },
      ]),
    },
    {
      id: 'note-rev1-p5-nested',
      paperId,
      pageNumber: 5,
      sourceRevision: 1,
      title: 'Revision 1 Note Nested Anchor',
      content: 'Observed on page 5 of revision 1 (nested)',
      anchors: JSON.stringify([
        { pageIndex: 4, pdfLocation: { pageNumber: 5, attachmentId: 'B', contentHash: 'hashB', sourceRevision: 2 } },
      ]),
    },
  ]);
  assert.equal(crossRevisionCitations.length, 2);
  for (const cite of crossRevisionCitations) {
    assert.equal(cite.attachmentId, undefined, 'must not stitch attachmentId from a different sourceRevision');
    assert.equal(cite.contentHash, undefined, 'must not stitch contentHash from a different sourceRevision');
    assert.equal(cite.sourceRevision, 1, 'must preserve original sourceRevision');
    const action = resolveQaCitationJumpAction(cite, {
      currentDocument: docRev2,
      pdfPageCount: 20,
      resolveBlockById: () => null,
      resolveBlocksOnPage: () => [],
    });
    assert.equal(action.kind, 'open-note');
    if (action.kind === 'open-note') {
      assert.equal(action.pageIndex, null);
      assert.equal(action.highlightTarget, null);
      assert.equal(action.sourceVerificationHint, 'check-source-pdf');
    }
  }

  // 2. Note on page 1 + anchor with pageIndex: null must NOT coerce null + 1 === 1 or stitch identity.
  const nullPageCitations = await retrieveSnapshot([
    {
      id: 'note-p1-null-anchor',
      paperId,
      pageNumber: 1,
      title: 'Page 1 Note',
      content: 'Page 1 note content',
      anchors: JSON.stringify([
        { pageIndex: null, attachmentId: 'B', contentHash: 'hashB', sourceRevision: 2 },
        { pageIndex: null, pdfLocation: { pageNumber: null, attachmentId: 'B', contentHash: 'hashB', sourceRevision: 2 } },
      ]),
    },
  ]);
  assert.equal(nullPageCitations.length, 1);
  assert.equal(nullPageCitations[0].attachmentId, undefined, 'pageIndex: null must never match page 1 via null + 1');
  assert.equal(nullPageCitations[0].contentHash, undefined, 'pageIndex: null must never stitch contentHash');
  assert.equal(nullPageCitations[0].sourceRevision, undefined, 'pageIndex: null must never stitch sourceRevision');

  // 3. Annotation carrying only old contentHash='oldHash' (no attachmentId) against sourceRevision=0, contentHash='newHash'
  //    must fail matchesAttachment() and return mismatch-attachment (never focus-annotation).
  assert.equal(matchesAttachment(docRev0NewHash, { contentHash: 'oldHash' }), false);
  assert.equal(matchesAttachment(docRev0NewHash, { contentHash: 'newHash' }), true);
  assert.equal(matchesAttachment(docRev0NewHash, { sourceRevision: 1 }), false);
  assert.equal(matchesAttachment(docRev0NewHash, { sourceRevision: 0 }), true);

  const annCitationWithOldHash: DocumentChatCitation = {
    id: 'ann-cite:old-hash',
    label: 'ANN1',
    noteId: 'ann-old-hash',
    paperId,
    sourceType: 'annotation',
    pageIndex: 2,
    contentHash: 'oldHash',
  };
  const jumpDirect = resolveQaCitationJumpAction(annCitationWithOldHash, {
    currentDocument: docRev0NewHash,
    pdfPageCount: 20,
    resolveBlockById: () => null,
    resolveBlocksOnPage: () => [],
  });
  assert.deepEqual(jumpDirect, { kind: 'mismatch-attachment', openInNewTab: false });

  // Also verify when citation omits identity and matchedAnnotation carries ONLY contentHash='oldHash'.
  const annCitationNoIdentity: DocumentChatCitation = {
    id: 'ann-cite:lookup-old-hash',
    label: 'ANN2',
    noteId: 'ann-old-hash-record',
    paperId,
    sourceType: 'annotation',
    pageIndex: 2,
  };
  const jumpViaMatchedAnnotation = resolveQaCitationJumpAction(annCitationNoIdentity, {
    currentDocument: docRev0NewHash,
    annotations: [{ id: 'ann-old-hash-record', blockId: 'blk-2', contentHash: 'oldHash' } as never],
    pdfPageCount: 20,
    resolveBlockById: () => ({ blockId: 'blk-2', pageIndex: 2, type: 'text' } as PositionedMineruBlock),
    resolveBlocksOnPage: () => [],
  });
  assert.deepEqual(jumpViaMatchedAnnotation, { kind: 'mismatch-attachment', openInNewTab: false });
});
