import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import React from 'react';
import {
  createDistillPreviewState,
  markDistillPreviewReady,
  type DistillPreviewState,
} from '../src/features/notes/noteDistillPreview.ts';
import type { ReaderNotesApi } from '../src/features/reader/hooks/useReaderNotes.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { createAiCommands, mapWithConcurrency } = require('../electron/backend/aiCommands.cjs');
const {
  MAX_PROTECTED_MATH_CHARS,
  collectProtectedTextRanges,
  estimateTextTokens,
  resolveDistillTokenBudget,
  trimTextToTokenBudget,
} = require('../electron/backend/prompts/tokenBudget.cjs');
const { splitTextSafely } = require('../electron/backend/prompts/noteDistillChunking.cjs');

function createContext() {
  return {
    agentMemoryStore: {},
    store: { load: () => ({ papers: [] }) },
    ragStore: {},
  };
}

function distillOptions(overrides: Record<string, unknown> = {}) {
  return {
    baseUrl: 'https://example.test/v1',
    apiKey: 'chat-key',
    model: 'chat-model',
    text: 'Sample excerpt text.',
    paperTitle: 'Paper Title',
    pageLabel: 'P1',
    ...overrides,
  };
}

function responsePayload(text: string) {
  return Response.json({
    choices: [{ message: { content: text } }],
  });
}

function createLongBlocks(count: number, repeatCount = 120) {
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    type: 'paragraph',
    page: index + 1,
    text: `Block_${index + 1} ${'aerodynamic rotor wake evidence '.repeat(repeatCount)}`,
  }));
}

function abortableFetchWait(signal?: AbortSignal | null) {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  });
}

// ---------------------------------------------------------------------------
// 1. aiCommands: Map-Reduce cancellation & zombie request protection
// ---------------------------------------------------------------------------

test('notes_distill_cancel aborts in-flight Map-Reduce and stops remaining chunks', async (t) => {
  let fetchCalls = 0;
  let abortedSignals = 0;
  let firstStarted!: () => void;
  const firstEntered = new Promise<void>((resolve) => { firstStarted = resolve; });

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    fetchCalls += 1;
    if (fetchCalls === 1) firstStarted();
    init.signal?.addEventListener('abort', () => { abortedSignals += 1; }, { once: true });
    return abortableFetchWait(init.signal);
  });

  const commands = createAiCommands(createContext());
  const sender = Object.assign(new EventEmitter(), { id: 77, isDestroyed: () => false });
  const event = { sender };
  const requestId = 'distill-cancel-test-1';

  const pending = commands.notes_distill_excerpt_openai_compatible({
    requestId,
    options: distillOptions({
      text: '',
      blocks: createLongBlocks(12, 120),
      contextWindow: 8_000,
      maxOutputTokens: 600,
    }),
  }, event);

  await firstEntered;
  const cancelled = await commands.notes_distill_cancel({ requestId }, event);
  assert.equal(cancelled, true);

  await assert.rejects(pending, (error: unknown) => (
    error instanceof Error
    && error.name === 'AbortError'
    && (error as Error & { code?: string }).code === 'NOTE_DISTILL_CANCELLED'
  ));
  assert.ok(fetchCalls <= 2, `remaining chunks must not launch after cancel, got ${fetchCalls}`);
  assert.ok(abortedSignals >= 1, 'in-flight fetch AbortSignal must be aborted');
  assert.equal(await commands.notes_distill_cancel({ requestId }, event), false);
});

test('destroying sender webContents aborts active distillation immediately', async (t) => {
  let destroyed = false;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    started();
    return abortableFetchWait(init.signal);
  });

  const commands = createAiCommands(createContext());
  const sender = Object.assign(new EventEmitter(), { id: 88, isDestroyed: () => destroyed });
  const pending = commands.notes_distill_excerpt_openai_compatible({
    requestId: 'sender-destroyed-req',
    options: distillOptions(),
  }, { sender });

  await entered;
  destroyed = true;
  sender.emit('destroyed');

  await assert.rejects(pending, (error: unknown) => (
    error instanceof Error && (error as Error & { code?: string }).code === 'NOTE_DISTILL_CANCELLED'
  ));
  assert.equal(await commands.notes_distill_cancel({ requestId: 'sender-destroyed-req' }, { sender }), false);
});

test('mapWithConcurrency aborts sibling worker on error so remaining paid requests never launch', async () => {
  const started: number[] = [];
  let siblingAborted = false;

  await assert.rejects(
    mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item: number, _index: number, signal: AbortSignal) => {
        started.push(item);
        if (item === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error('HTTP 500: upstream failure');
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            siblingAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      },
    ),
    /HTTP 500: upstream failure/,
  );

  assert.equal(siblingAborted, true, 'sibling worker must receive abort signal');
  assert.deepEqual(started.sort((a, b) => a - b), [0, 1], 'remaining items 2..5 must never start');
});

test('Map phase aborts sibling HTTP requests on first batch failure and launches no remaining batches', async (t) => {
  let fetchCalls = 0;
  let siblingSignal: AbortSignal | null | undefined;
  let bothStarted!: () => void;
  const bothEntered = new Promise<void>((resolve) => { bothStarted = resolve; });

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    fetchCalls += 1;
    const callIndex = fetchCalls;
    if (callIndex === 2) {
      siblingSignal = init.signal;
      bothStarted();
      return abortableFetchWait(init.signal);
    }
    if (callIndex === 1) {
      await bothEntered;
      // Non-retryable 400 fails immediately so batch 1 rejects while batch 2 is in flight.
      return new Response('bad request on batch 1', { status: 400 });
    }
    return responsePayload('SHOULD NEVER RUN');
  });

  const commands = createAiCommands(createContext());
  await assert.rejects(
    commands.notes_distill_excerpt_openai_compatible({
      options: distillOptions({
        text: '',
        blocks: createLongBlocks(12, 120),
        contextWindow: 8_000,
        maxOutputTokens: 600,
      }),
    }),
    /HTTP 400: bad request on batch 1/,
  );

  assert.equal(fetchCalls, 2, `only the 2 concurrent batches may start, got ${fetchCalls}`);
  assert.equal(siblingSignal?.aborted, true, 'sibling batch fetch AbortSignal must be aborted immediately');
});

test('Map phase strips appendContext while final Reduce retains appendContext', async (t) => {
  const mapPayloads: Array<Record<string, unknown>> = [];
  const finalPayloads: Array<Record<string, unknown>> = [];

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
    const user = JSON.parse(body.messages?.find((m) => m.role === 'user')?.content ?? '{}');

    if (/Map stage: extract/.test(system)) {
      mapPayloads.push(user);
      return responsePayload('SHORT MAP DIGEST');
    }
    if (/ONE coherent excerpt card/.test(system)) {
      finalPayloads.push(user);
      return responsePayload(JSON.stringify({
        title: 'Final card',
        kind: 'synthesis',
        suggestedTags: ['tag'],
        text: 'Final fused result.',
      }));
    }
    return responsePayload(JSON.stringify({ title: 'Single', text: 'Single' }));
  });

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: distillOptions({
      text: '',
      blocks: createLongBlocks(10, 100),
      contextWindow: 8_000,
      maxOutputTokens: 600,
      appendContext: {
        cardTitle: 'Existing Card',
        existingSummary: 'Previously summarized context.',
      },
    }),
  });

  assert.equal(result.meta.chunked, true);
  assert.ok(mapPayloads.length >= 2);
  assert.ok(
    mapPayloads.every((payload) => !Object.prototype.hasOwnProperty.call(payload, 'appendContext')),
    'Map payloads must not include appendContext',
  );
  assert.equal(finalPayloads.length, 1);
  assert.deepEqual(finalPayloads[0].appendContext, {
    cardTitle: 'Existing Card',
    existingSummary: 'Previously summarized context.',
  });
});

test('upstream AbortError without local cancellation is not misclassified as NOTE_DISTILL_CANCELLED', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    const err = new Error('upstream socket body read aborted');
    err.name = 'AbortError';
    throw err;
  });

  const commands = createAiCommands(createContext());
  await assert.rejects(
    commands.notes_distill_excerpt_openai_compatible({
      requestId: 'upstream-abort-not-cancel',
      options: distillOptions(),
    }),
    (error: unknown) => (
      error instanceof Error
      && (error as Error & { code?: string }).code !== 'NOTE_DISTILL_CANCELLED'
      && !/NOTE_DISTILL_CANCELLED/.test(error.message)
    ),
  );
});

test('hierarchical Reduce accounts for finalBasePayload + existingSummary and runs bounded multi-round while loop (<= 3)', async (t) => {
  let intermediateRoundsObserved = 0;
  let intermediateCalls = 0;
  let finalReduceCalls = 0;
  const intermediatePayloads: Array<Record<string, unknown>> = [];
  let finalReduceTokens = 0;
  const budget = resolveDistillTokenBudget({ contextWindow: 8_000, maxOutputTokens: 600 });

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
    const user = JSON.parse(body.messages?.find((m) => m.role === 'user')?.content ?? '{}');

    if (/Map stage: extract/.test(system)) {
      // Return large digests so multiple hierarchical reduce rounds are required
      return responsePayload(`MAP_DIGEST ${'dense technical finding '.repeat(140)}`);
    }
    if (/faithful consolidated Markdown digest/.test(system)) {
      intermediateCalls += 1;
      intermediatePayloads.push(user);
      const digests = user.digests as Array<{ text: string }>;
      // Gently shrink across rounds so round 1 is still over budget, forcing round 2+,
      // and even if slow to shrink, total rounds stays bounded at <= 3.
      const prevRound = digests.some((d) => d.text.startsWith('R2:'))
        ? 3
        : digests.some((d) => d.text.startsWith('R1:'))
          ? 2
          : 1;
      intermediateRoundsObserved = Math.max(intermediateRoundsObserved, prevRound);
      if (prevRound === 1) {
        return responsePayload(`R1: ${'intermediate summary finding '.repeat(260)}`);
      }
      if (prevRound === 2) {
        return responsePayload(`R2: ${'condensed summary finding '.repeat(260)}`);
      }
      return responsePayload('R3: final compact digest');
    }
    if (/ONE coherent excerpt card/.test(system)) {
      finalReduceCalls += 1;
      finalReduceTokens = estimateTextTokens(JSON.stringify(user));
      return responsePayload(JSON.stringify({
        title: 'Multi-round reduced card',
        kind: 'synthesis',
        suggestedTags: ['hierarchical'],
        text: 'Reduced output.',
      }));
    }
    return responsePayload(JSON.stringify({ title: 'Unexpected', text: 'Unexpected' }));
  });

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: distillOptions({
      text: '',
      blocks: createLongBlocks(24, 130),
      contextWindow: 8_000,
      maxOutputTokens: 600,
      appendContext: {
        cardTitle: 'Large Target Card',
        existingSummary: 'existing background token overhead '.repeat(90),
      },
    }),
  });

  assert.equal(result.title, 'Multi-round reduced card');
  assert.ok(intermediateCalls >= 2, `expected multiple intermediate reduce calls, got ${intermediateCalls}`);
  assert.ok(intermediateRoundsObserved >= 2 && intermediateRoundsObserved <= 3,
    `expected 2..3 hierarchical reduce rounds, got ${intermediateRoundsObserved}`);
  assert.equal(finalReduceCalls, 1);
  assert.ok(
    intermediatePayloads.every((payload) => !Object.prototype.hasOwnProperty.call(payload, 'appendContext')),
    'Intermediate reduce payloads must omit appendContext',
  );
  assert.ok(
    finalReduceTokens <= budget.inputTokenBudget,
    `final reduce tokens (${finalReduceTokens}) should fit within inputTokenBudget (${budget.inputTokenBudget})`,
  );
});

test('Reduce triggers intermediate pass when appendContext + JSON overhead pushes total over budget', async (t) => {
  let intermediateCalled = false;
  const budget = resolveDistillTokenBudget({ contextWindow: 8_000, maxOutputTokens: 600 });
  // Make 2 map digests whose raw join is BELOW inputTokenBudget (~2000 tokens < 3444),
  // but with appendContext.existingSummary (~680 tokens) + basePayload + JSON keys exceeds budget?
  // With contextWindow 8000, maxOutputTokens 600: reserved=600, inputTokenBudget=floor((8000-600-1800)*0.82)=4592, appendSummaryMaxTokens=918.
  // Pick 2 digests of ~2050 tokens each -> joined ~4100 <= 4592, plus existingSummary (~880) + JSON overhead -> > 4592!
  const digestText = 'quantitative metric value '.repeat(260); // ~6760 chars -> ~1932 tokens each
  const twoDigestsJoinedTokens = estimateTextTokens(`${digestText}\n\n${digestText}`);
  assert.ok(twoDigestsJoinedTokens < budget.inputTokenBudget, 'raw digests alone must be under budget');

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
    if (/Map stage: extract/.test(system)) {
      return responsePayload(digestText);
    }
    if (/faithful consolidated Markdown digest/.test(system)) {
      intermediateCalled = true;
      return responsePayload('Compact merged digest.');
    }
    return responsePayload(JSON.stringify({
      title: 'Budget-safe append',
      kind: 'result',
      suggestedTags: [],
      text: 'Done.',
    }));
  });

  const commands = createAiCommands(createContext());
  await commands.notes_distill_excerpt_openai_compatible({
    options: distillOptions({
      text: '',
      blocks: createLongBlocks(6, 220),
      contextWindow: 8_000,
      maxOutputTokens: 600,
      appendContext: {
        cardTitle: 'Existing Card Title',
        existingSummary: 'existing summary detail '.repeat(140),
      },
    }),
  });

  assert.equal(intermediateCalled, true, 'intermediate reduce must trigger when full JSON payload exceeds budget');
});

test('hierarchical Reduce strictly caps intermediate rounds at 3 and trims final Reduce payload within budget', async (t) => {
  const roundCounts: number[] = [];
  let currentRoundDepth = 0;
  let finalReduceTokens = 0;
  const budget = resolveDistillTokenBudget({ contextWindow: 8_000, maxOutputTokens: 600 });

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
    const user = JSON.parse(body.messages?.find((m) => m.role === 'user')?.content ?? '{}');

    if (/Map stage: extract/.test(system)) {
      return responsePayload(`MAP_0 ${'uncompressible technical content '.repeat(260)}`);
    }
    if (/faithful consolidated Markdown digest/.test(system)) {
      const digests = user.digests as Array<{ text: string }>;
      const maxPrev = digests.reduce((acc, d) => {
        const match = /^R(\d+):/.exec(d.text);
        return Math.max(acc, match ? Number(match[1]) : 0);
      }, 0);
      const nextDepth = maxPrev + 1;
      currentRoundDepth = Math.max(currentRoundDepth, nextDepth);
      roundCounts.push(nextDepth);
      return responsePayload(`R${nextDepth}: ${'still huge intermediate digest '.repeat(280)}`);
    }
    finalReduceTokens = estimateTextTokens(JSON.stringify(user));
    return responsePayload(JSON.stringify({
      title: 'Bounded 3-round card',
      kind: 'synthesis',
      suggestedTags: [],
      text: 'Bounded result.',
    }));
  });

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: distillOptions({
      text: '',
      blocks: createLongBlocks(32, 140),
      contextWindow: 8_000,
      maxOutputTokens: 600,
    }),
  });

  assert.equal(result.title, 'Bounded 3-round card');
  assert.equal(currentRoundDepth, 3, `intermediate reduce must stop at 3 rounds, observed ${currentRoundDepth} (${roundCounts.join(',')})`);
  assert.ok(finalReduceTokens > 0);
  assert.ok(
    finalReduceTokens <= budget.inputTokenBudget,
    `final Reduce payload (${finalReduceTokens} tokens) must never exceed inputTokenBudget (${budget.inputTokenBudget})`,
  );
});

// ---------------------------------------------------------------------------
// 2. tokenBudget: unclosed $$, multi-paragraph $$, oversized $$, start === 0
// ---------------------------------------------------------------------------

test('collectProtectedTextRanges ignores unclosed/odd and multi-paragraph $$ while preserving real closed formulas', () => {
  const realFormula = '$$\nE = mc^2\n$$';
  const textWithStrayDollar = [
    'Paragraph 1 has an unclosed $$ delimiter here.',
    'Paragraph 2 normal text '.repeat(80),
    realFormula,
    'Paragraph 3 closing text '.repeat(80),
  ].join('\n\n');

  const ranges = collectProtectedTextRanges(textWithStrayDollar);
  const formulaStart = textWithStrayDollar.indexOf(realFormula);
  assert.ok(
    ranges.some((r: { start: number; end: number }) => r.start === formulaStart && r.end === formulaStart + realFormula.length),
    'real closed display formula after stray $$ must remain protected',
  );
  assert.ok(
    ranges.every((r: { start: number; end: number }) => r.end - r.start <= MAX_PROTECTED_MATH_CHARS),
    'no protected range may swallow text beyond cap',
  );

  const chunks = splitTextSafely(textWithStrayDollar, 80);
  assert.ok(chunks.length >= 4, `text with unclosed $$ must split cleanly into chunks, got ${chunks.length}`);
  assert.equal(chunks.filter((chunk: string) => chunk.includes(realFormula)).length, 1);

  const oversizedMath = `$$\n${'x + '.repeat(1200)}y\n$$`;
  assert.ok(oversizedMath.length > MAX_PROTECTED_MATH_CHARS);
  assert.equal(collectProtectedTextRanges(oversizedMath).length, 0);
  const splitOversized = splitTextSafely(oversizedMath, 100);
  assert.ok(splitOversized.length > 1, 'oversized math block above cap must split cleanly');
});

test('trimTextToTokenBudget falls back gracefully instead of returning empty string when protected math starts at index 0', () => {
  const hugeLeadingFormula = `$$\n${'a_i + b_i + '.repeat(200)}c\n$$`;
  assert.ok(hugeLeadingFormula.length < MAX_PROTECTED_MATH_CHARS);
  const trimmed = trimTextToTokenBudget(hugeLeadingFormula, 30);
  assert.ok(trimmed.length > 0, 'must not return empty string when protected block starts at 0');
  assert.ok(estimateTextTokens(trimmed) <= 30, `trimmed tokens (${estimateTextTokens(trimmed)}) must respect budget`);

  const leadingWhitespaceFormula = `   ${hugeLeadingFormula}`;
  const trimmedWs = trimTextToTokenBudget(leadingWhitespaceFormula, 30);
  assert.ok(trimmedWs.length > 0, 'must not return empty string when only whitespace precedes protected block');
  assert.ok(estimateTextTokens(trimmedWs) <= 30);
});

// ---------------------------------------------------------------------------
// 3. src/services/noteDistill.ts: signal abort invokes cancel IPC & propagates AbortError
// ---------------------------------------------------------------------------

async function loadNoteDistillService() {
  const mocks: Record<string, string> = {
    '../platform/electron/core': 'export const invoke = (...args) => globalThis.__b5DistillInvoke(...args);',
    './modelPresets': 'export const loadQaModelPreset = async () => globalThis.__b5DistillModel;',
    './blockReparse': 'export const reparseBlockWithAi = async () => ({ reparsedText: "", modelName: "m" });',
  };
  const bundle = await build({
    entryPoints: ['src/services/noteDistill.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'b5-note-distill-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => (
          mocks[args.path] ? { path: args.path, namespace: 'b5-mock' } : undefined
        ));
        builder.onLoad({ filter: /.*/, namespace: 'b5-mock' }, (args) => ({
          contents: mocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const mod = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports as {
    distillExcerpt: (req: { text?: string }, signal?: AbortSignal) => Promise<unknown>;
  };
}

test('distillExcerpt sends requestId, calls notes_distill_cancel on abort, and propagates AbortError cleanly', async () => {
  const { distillExcerpt } = await loadNoteDistillService();
  const globals = globalThis as Record<string, unknown>;
  const calls: Array<{ command: string; payload: Record<string, unknown> }> = [];
  let rejectDistill!: (err: Error) => void;
  let started!: () => void;
  const distillStarted = new Promise<void>((resolve) => { started = resolve; });

  globals.__b5DistillModel = { apiKey: 'k', baseUrl: 'https://example.test/v1', model: 'm' };
  globals.__b5DistillInvoke = async (command: string, payload: Record<string, unknown>) => {
    calls.push({ command, payload });
    if (command === 'notes_distill_excerpt_openai_compatible') {
      started();
      return new Promise((_resolve, reject) => { rejectDistill = reject; });
    }
    if (command === 'notes_distill_cancel') {
      rejectDistill(new Error("Error invoking remote method 'paperquay:invoke': Error: NOTE_DISTILL_CANCELLED: cancelled"));
      return true;
    }
    return null;
  };

  try {
    // Pre-aborted signal rejects immediately without calling IPC
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      distillExcerpt({ text: 'hello' }, preAborted.signal),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.equal(calls.length, 0);

    // Mid-flight abort invokes notes_distill_cancel with matching requestId
    const controller = new AbortController();
    const pending = distillExcerpt({ text: 'long excerpt' }, controller.signal);
    await distillStarted;
    controller.abort();

    await assert.rejects(pending, (error: unknown) => (
      error instanceof Error
      && error.name === 'AbortError'
      && !/NOTE_DISTILL_FAILED/.test(error.message)
    ));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, 'notes_distill_excerpt_openai_compatible');
    assert.equal(calls[1].command, 'notes_distill_cancel');
    assert.equal(typeof calls[0].payload.requestId, 'string');
    assert.ok((calls[0].payload.requestId as string).length > 0);
    assert.equal(calls[1].payload.requestId, calls[0].payload.requestId);
  } finally {
    delete globals.__b5DistillModel;
    delete globals.__b5DistillInvoke;
  }
});

// ---------------------------------------------------------------------------
// 4. useReaderNotes.ts: abort signal, commit lock, reidentify stale closure
// ---------------------------------------------------------------------------

type HookFixtures = {
  preview: DistillPreviewState | null;
  api: ReaderNotesApi;
  signals: Array<AbortSignal | undefined>;
  crops: string[];
  saved: unknown[];
  createNoteImpl: (request: unknown) => Promise<unknown>;
  generateImpl: (input: unknown, signal?: AbortSignal) => Promise<{ title: string; text: string }>;
  reidentifyImpl: () => Promise<{ reparsedText: string }>;
  patch: (patch: Partial<DistillPreviewState>) => void;
};

const runtime = globalThis as typeof globalThis & {
  __b5HookFixtures: HookFixtures;
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

const hookBundlePromise = build({
  stdin: {
    contents: `
      import React from 'react';
      import { NoteDistillPreviewPanel } from './src/features/notes/NoteDistillPreviewPanel';
      import { useReaderNotes } from './src/features/reader/hooks/useReaderNotes';
      const noop = () => {};
      const currentDocument = { workspaceId: 'paper-1', title: 'Paper' };
      const settings = { noteDistillOutputLanguage: 'follow-ui', uiLanguage: 'en-US' };
      export function Harness({ initial, panel }) {
        const [preview, setPreview] = React.useState(initial);
        const [busy, setBusy] = React.useState(false);
        const [visionBusy, setVisionBusy] = React.useState(false);
        const [notes, setNotes] = React.useState([]);
        const [target, setTarget] = React.useState(null);
        const [status, setStatus] = React.useState('');
        const lRef = React.useRef((_zh, en) => en);
        const blockById = React.useMemo(() => new Map([
          ['eq', {
            blockId: 'eq', blockIndex: 0, pageIndex: 0, type: 'equation',
            content: '$$x=1$$', bbox: [0, 0, 100, 100],
          }],
        ]), []);
        const api = useReaderNotes({
          distillPreview: preview, setDistillPreview: setPreview,
          distillPreviewAppendTarget: target, setDistillPreviewAppendTarget: setTarget,
          selectionDistilling: busy, setSelectionDistilling: setBusy,
          setDistillVisionBusy: setVisionBusy, distillVisionAvailable: true,
          currentDocument, settings, lRef, notes, setNotes, locale: 'en-US',
          flatBlocks: [],
          pdfSource: { kind: 'url', url: 'test.pdf' }, setStatusMessage: setStatus,
          setNotesSaving: noop, setNotesError: noop, setActiveNoteId: noop,
          setReaderNoteExternalUpdate: noop, setAssistantActivePanel: noop,
        }, { blockById });
        const f = globalThis.__b5HookFixtures;
        f.api = api;
        f.preview = preview;
        f.patch = api.handlePatchDistillPreview;
        return React.createElement(React.Fragment, null,
          React.createElement('output', { 'data-status': true }, status),
          preview && panel ? React.createElement(NoteDistillPreviewPanel, {
            state: preview, supportsVision: true, canReidentify: api.canReidentifyDistillPreview,
            reidentifiableBlockIds: api.reidentifiableDistillBlockIds, reidentifying: visionBusy,
            onStateChange: api.handlePatchDistillPreview, onGenerate: () => api.handleGenerateDistillPreview(),
            onReidentify: (id) => api.handleReidentifyDistillPreview(id),
            onConfirm: () => api.commitDistillPreview(), onCancel: api.handleCancelDistillPreview,
          }) : null
        );
      }
    `,
    loader: 'tsx',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'b5-hook-fixtures',
    setup(builder) {
      const mocks = [
        {
          filter: /services\/noteDistill(?:\.ts)?$/,
          contents: `
            export async function distillExcerpt(input, signal) {
              const f = globalThis.__b5HookFixtures;
              f.signals.push(signal);
              return f.generateImpl(input, signal);
            }
            export async function reidentifyExcerptImage() {
              return globalThis.__b5HookFixtures.reidentifyImpl();
            }
          `,
        },
        {
          filter: /pdf\/pdfBlockCrop$/,
          contents: `export async function getPdfBlockCropDataUrl(_source, block) {
            globalThis.__b5HookFixtures.crops.push(block.blockId);
            return 'data:image/png;base64,crop';
          }`,
        },
        {
          filter: /services\/notes(?:\.ts)?$/,
          contents: `
            export async function createNote(request) {
              return globalThis.__b5HookFixtures.createNoteImpl(request);
            }
            export async function updateNote(id, patch) {
              globalThis.__b5HookFixtures.saved.push(patch);
              return { ...patch, id };
            }
            export const listAllNotes = async () => [];
            export const deleteNote = async () => {};
          `,
        },
        {
          filter: /services\/modelPresets(?:\.ts)?$/,
          contents: `export const loadQaModelPreset = async () => ({ supportsVision: true });`,
        },
        {
          filter: /i18n\/uiLanguage(?:\.ts)?$/,
          contents: `export const useLocaleText = () => (_zh, en) => en;`,
        },
        {
          filter: /ui\/dialog$/,
          contents: `import React from 'react'; export const Dialog = ({ children }) => React.createElement('div', { role: 'dialog' }, children);`,
        },
      ];
      for (const mock of mocks) {
        builder.onResolve({ filter: mock.filter }, () => ({ path: mock.filter.source, namespace: 'b5-hook' }));
        builder.onLoad({ filter: /.*/, namespace: 'b5-hook' }, (args) => (
          args.path === mock.filter.source ? { contents: mock.contents, loader: 'js' } : undefined
        ));
      }
    },
  }],
});

async function mountHook(t: TestContext, initial: DistillPreviewState, panel = true) {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url: 'http://localhost/' });
  for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'Event', 'CustomEvent']) {
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
  runtime.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const fixtures: HookFixtures = {
    preview: initial,
    api: undefined!,
    patch: undefined!,
    signals: [],
    crops: [],
    saved: [],
    createNoteImpl: async (request: unknown) => {
      fixtures.saved.push(request);
      return { ...(request as Record<string, unknown>), id: 'note-1' };
    },
    generateImpl: async () => ({ title: 'T', text: 'D' }),
    reidentifyImpl: async () => ({ reparsedText: '$$x = 2$$' }),
  };
  runtime.__b5HookFixtures = fixtures;
  const bundle = await hookBundlePromise;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const { Harness } = mod.exports as { Harness: React.ComponentType<Record<string, unknown>> };
  const container = dom.window.document.querySelector('main')!;
  const root = createRoot(container);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await React.act(async () => root.unmount());
  };
  t.after(async () => {
    await unmount();
    dom.window.close();
  });
  await React.act(async () => root.render(React.createElement(Harness, { initial, panel })));
  return { fixtures, container, unmount };
}

function makeReadyPreview(): DistillPreviewState {
  const base = createDistillPreviewState({
    selectedExcerpt: {
      text: 'Original equation $x=1$',
      source: 'pdf',
      createdAt: 1,
      pdfLocation: { pageNumber: 1, bbox: [0, 0, 100, 100] },
    },
  });
  return markDistillPreviewReady(base, { title: 'Initial Title', text: 'Initial draft body.' });
}

test('useReaderNotes cancels in-flight distill AbortSignal when preview is cancelled', async (t) => {
  const initial = makeReadyPreview();
  const { fixtures } = await mountHook(t, initial, false);
  let resolveGenerate!: (value: { title: string; text: string }) => void;
  fixtures.generateImpl = (_input, signal) => new Promise((resolve, reject) => {
    resolveGenerate = resolve;
    signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  });

  let pending!: Promise<void>;
  await React.act(async () => {
    pending = fixtures.api.handleGenerateDistillPreview();
  });
  assert.equal(fixtures.signals.length, 1);
  assert.equal(fixtures.signals[0]?.aborted, false);

  await React.act(async () => {
    fixtures.api.handleCancelDistillPreview();
    await pending;
  });
  assert.equal(fixtures.signals[0]?.aborted, true, 'cancelling preview must abort active distill signal');
  assert.equal(fixtures.preview, null);
  void resolveGenerate;
});

test('commitDistillPreview locks against double-click, ignores cancel while committing, and preserves ready phase', async (t) => {
  const initial = makeReadyPreview();
  const { fixtures, container } = await mountHook(t, initial, true);

  let failSave!: (error: Error) => void;
  fixtures.createNoteImpl = (request) => new Promise((_resolve, reject) => {
    fixtures.saved.push(request);
    failSave = reject;
  });

  let firstCommit!: Promise<void>;
  await React.act(async () => {
    firstCommit = fixtures.api.commitDistillPreview();
    await fixtures.api.commitDistillPreview();
  });

  assert.equal(fixtures.saved.length, 1, 'double-click must only trigger one createNote call');
  assert.equal(fixtures.api.distillCommitting, true);
  assert.equal(fixtures.preview?.phase, 'ready', 'committing must not switch phase to processing');

  // Cancel during active commit must be ignored so user is not misled while SQLite write is in flight
  await React.act(async () => {
    fixtures.api.handleCancelDistillPreview();
  });
  assert.ok(fixtures.preview !== null, 'cancel during active commit must not close preview');
  assert.equal(fixtures.api.distillCommitting, true);
  assert.doesNotMatch(container.querySelector('output')?.textContent ?? '', /cancelled/i);

  // Simulate save failure -> stays ready and lock releases so retry works
  await React.act(async () => {
    failSave(new Error('DB write failed'));
    await firstCommit;
  });
  assert.equal(fixtures.preview?.phase, 'ready');
  assert.equal(fixtures.api.distillCommitting, false);

  // Retry succeeds
  fixtures.createNoteImpl = async (request) => {
    fixtures.saved.push(request);
    return { ...(request as Record<string, unknown>), id: 'note-ok' };
  };
  await React.act(async () => {
    await fixtures.api.commitDistillPreview();
  });
  assert.equal(fixtures.saved.length, 2);
  assert.equal(fixtures.preview, null);
});

test('upstream AbortError without local cancel resets phase from processing back to editing and reports error', async (t) => {
  const initial = makeReadyPreview();
  const { fixtures, container } = await mountHook(t, initial, false);

  fixtures.generateImpl = async () => {
    const err = new Error('upstream stream timeout abort');
    err.name = 'AbortError';
    throw err;
  };

  await React.act(async () => {
    await fixtures.api.handleGenerateDistillPreview();
  });

  assert.equal(fixtures.signals[0]?.aborted, false, 'local controller was never aborted');
  assert.equal(fixtures.preview?.phase, 'editing', 'modal must reset from processing back to editing');
  assert.ok((container.querySelector('output')?.textContent ?? '').length > 0, 'error status must be surfaced');
});

test('unmounting useReaderNotes aborts in-flight Map-Reduce distill immediately', async (t) => {
  const initial = makeReadyPreview();
  const { fixtures, unmount } = await mountHook(t, initial, false);
  fixtures.generateImpl = (_input, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  });

  let pending!: Promise<void>;
  await React.act(async () => {
    pending = fixtures.api.handleGenerateDistillPreview();
  });
  assert.equal(fixtures.signals[0]?.aborted, false);

  await unmount();
  await pending;
  assert.equal(fixtures.signals[0]?.aborted, true, 'unmounting tab must abort in-flight distill signal');
});

test('handlePatchDistillPreview synchronously updates ref so same-tick reidentify sees updated activeBlockIds and edits', async (t) => {
  const multiInitial = createDistillPreviewState({
    selectedExcerpt: {
      text: 'Intro\n\n$$x=1$$',
      source: 'blocks',
      createdAt: 1,
      blockId: 'intro',
      blockIds: ['intro', 'eq'],
      structuredBlocks: [
        { blockId: 'intro', blockType: 'paragraph', pageIndex: 0, text: 'Intro' },
        { blockId: 'eq', blockType: 'equation', pageIndex: 0, text: '$$x=1$$' },
      ],
    },
  });
  const { fixtures } = await mountHook(t, multiInitial, false);

  // Exclude 'eq' via handlePatchDistillPreview and invoke handleReidentifyDistillPreview('eq') in the SAME tick
  await React.act(async () => {
    fixtures.api.handlePatchDistillPreview({ activeBlockIds: ['intro'] });
    await fixtures.api.handleReidentifyDistillPreview('eq');
  });
  assert.deepEqual(fixtures.crops, [], 'same-tick excluded block must not invoke vision crop');

  // Re-include 'eq' and verify same-tick focus patch + concurrent edits during async vision survive
  let finishVision!: (result: { reparsedText: string }) => void;
  fixtures.reidentifyImpl = () => new Promise((resolve) => { finishVision = resolve; });
  let reidentifyPromise!: Promise<void>;
  await React.act(async () => {
    fixtures.api.handlePatchDistillPreview({
      activeBlockIds: ['intro', 'eq'],
      userFocus: 'Focus on boundary conditions',
      reidentifyRequested: true,
    });
    reidentifyPromise = fixtures.api.handleReidentifyDistillPreview('eq');
  });

  await React.act(async () => {
    fixtures.api.handlePatchDistillPreview({ title: 'User Edited Title', distilledText: 'User edited draft.' });
  });

  await React.act(async () => {
    finishVision({ reparsedText: '$$E = mc^2$$' });
    await reidentifyPromise;
  });

  assert.deepEqual(fixtures.crops, ['eq']);
  assert.equal(fixtures.preview?.blockSourceOverrides.eq, '$$E = mc^2$$');
  assert.equal(fixtures.preview?.aiEnhanced, true);
  assert.equal(fixtures.preview?.reidentifyRequested, true);
  assert.equal(fixtures.preview?.userFocus, 'Focus on boundary conditions');
  assert.equal(fixtures.preview?.title, 'User Edited Title');
  assert.equal(fixtures.preview?.distilledText, 'User edited draft.');
});
