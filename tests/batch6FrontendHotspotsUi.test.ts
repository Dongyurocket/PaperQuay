import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import cytoscape from 'cytoscape';
import { build, stop } from 'esbuild';
import { JSDOM } from 'jsdom';
import axe from 'axe-core';

import { BlockVisualRepairSession } from '../src/features/blocks/BlockVisualRepairSession.ts';
import { GraphCanvasController } from '../src/features/graph/GraphCanvasController.ts';
import type { RunGraphLayoutOptions } from '../src/features/graph/graphLayout.ts';
import type { KnowledgeGraphSnapshot } from '../src/types/knowledgeGraph.ts';

function graph(size = 6): KnowledgeGraphSnapshot {
  return {
    generatedAt: 1,
    nodes: Array.from({ length: size }, (_, index) => ({
      id: String(index), type: 'paper', label: 'Paper ' + index,
    })),
    edges: Array.from({ length: size - 1 }, (_, index) => ({
      id: 'e' + index, source: '0', target: String(index + 1),
      type: 'related_by_embedding', label: 'Similarity', weight: index + 1,
    })),
  };
}

function mountGraph(t: TestContext) {
  const cy = cytoscape({ headless: true, layout: { name: 'preset' } });
  const layouts: RunGraphLayoutOptions[] = [];
  const events: number[] = [];
  const cancelled: number[] = [];
  const viewport = { visible: true, cached: false };
  const canvas = new GraphCanvasController(cy, {
    hasSize: () => viewport.visible,
    cancelLayout: () => { cancelled.push(layouts.length); },
    restore: () => viewport.cached ? cy.nodes().length : 0,
    layout: async (_, options) => {
      layouts.push(options);
      return { mode: options.mode, durationMs: layouts.length, nodeCount: cy.nodes().length, strategy: 'grid' };
    },
    onLayout: (result) => events.push(result.durationMs),
  });
  t.after(() => { if (!cy.destroyed()) canvas.dispose(); });
  const sync = (data: KnowledgeGraphSnapshot, scope = 'papers', mode: RunGraphLayoutOptions['mode'] = 'global') =>
    canvas.syncSnapshot(data, scope, { mode, signature: scope }, { localizeNodeLabel: (node) => node.label });
  return { canvas, cy, sync, layouts, events, viewport, cancelled };
}

test('canvas preserves viewport and nodes across edge insert, move, recovery and removal', (t) => {
  const { canvas, cy, sync, layouts } = mountGraph(t);
  const data = graph();
  sync(data);
  cy.$id('0').position({ x: 71, y: 42 });
  canvas.zoomBy(1.5);
  const pan = { ...cy.pan() };
  canvas.preserveNextRelationView();
  data.edges[0].target = '3';
  data.edges.pop();
  data.edges.push({ ...data.edges[1], id: 'added' });
  cy.$id('e1').remove();
  sync(data, 'relations');
  assert.equal(cy.$id('e0').target().id(), '3');
  assert.ok(cy.$id('added').nonempty() && cy.$id('e1').nonempty() && cy.$id('e4').empty());
  assert.deepEqual(cy.$id('0').position(), { x: 71, y: 42 });
  canvas.resize();
  assert.equal(cy.zoom(), 1.5);
  assert.deepEqual(cy.pan(), pan);
  assert.equal(layouts.length, 1);
});

test('canvas filters endpoints, highlights matches and health, focuses nodes and selects edges', (t) => {
  const { canvas, cy, sync } = mountGraph(t);
  const data = graph();
  data.nodes[1] = { id: '1', type: 'note', label: 'Note', healthIssues: ['orphan'] };
  const filtered = GraphCanvasController.filterSnapshot(data,
    { paper: true },
    { related_by_embedding: true },
    { aggregateEnabled: false, aggregateThreshold: 1 }, new Set(), 'Other');
  assert.equal(filtered.nodes.length, 5);
  assert.equal(filtered.edges.length, 4);
  sync(data);
  canvas.setHighlight(new Set(['0']), true);
  canvas.setHealthHighlight('orphan');
  assert.ok(cy.$id('0').hasClass('search-match'));
  assert.ok(cy.$id('1').hasClass('search-dim') && cy.$id('1').hasClass('health-alert'));
  canvas.setHighlight(new Set(), false);
  canvas.setHealthHighlight(null);
  assert.equal(cy.$('.health-alert, .search-dim').length, 0);
  assert.equal(canvas.focusNode('missing'), false);
  assert.equal(canvas.focusNode('1'), true);
  assert.ok(cy.$id('1').selected() && cy.$id('0').hasClass('focused'));
  canvas.select('e1');
  assert.ok(cy.$id('2').hasClass('focused') && cy.$id('1').hasClass('faded'));
  canvas.clearSelection();
  assert.equal(cy.$(':selected, .focused, .faded').length, 0);
});

test('canvas LOD refreshes equal-sized edge sets and restores every edge on zoom in', (t) => {
  const { canvas, cy, sync } = mountGraph(t);
  const data = graph();
  const lod = { lodEnabled: true, lodRatio: 0.2 };
  sync(data);
  cy.zoom(0.3);
  canvas.syncLod(data, lod);
  assert.equal(cy.$('.lod-hidden').length, 4);
  data.edges[0].weight = 100;
  sync(data);
  canvas.syncLod(data, lod);
  assert.equal(cy.$id('e0').hasClass('lod-hidden'), false);
  assert.equal(cy.$id('e4').hasClass('lod-hidden'), true);
  cy.zoom(1.1);
  canvas.syncLod(data, lod);
  assert.equal(cy.$('.lod-hidden').length, 0);
});

test('canvas defers hidden layouts, supersedes stale scope results and honors cached positions', async (t) => {
  const { sync, viewport, canvas, layouts, events, cancelled } = mountGraph(t);
  viewport.visible = false;
  sync(graph());
  canvas.resize();
  assert.equal(layouts.length, 0);
  viewport.visible = true;
  canvas.resize();
  sync(graph(), 'authors');
  await Promise.resolve();
  assert.deepEqual(events, [2]);
  assert.deepEqual(cancelled, [1]);
  assert.equal(layouts[1].signature, 'authors');
  viewport.cached = true;
  sync(graph(), 'categories');
  assert.equal(layouts.length, 2);
  canvas.rerunLayout({ mode: 'local', localLayout: 'radial', signature: 'invalid' });
  assert.equal(layouts[2].signature, undefined);
  canvas.dispose();
  await Promise.resolve();
  assert.deepEqual(events, [2]);
  assert.ok(canvas.cy.destroyed());
});

test('canvas places new neighbors distinctly, preserves old positions and rejects 45 degree degeneration', async (t) => {
  const { cy, layouts, sync } = mountGraph(t);
  sync(graph());
  cy.nodes().positions((_, i) => ({ x: i % 3 * 80, y: Math.floor(i / 3) * 80 }));
  sync(graph(8));
  assert.deepEqual(cy.$id('4').position(), { x: 80, y: 80 });
  assert.notDeepEqual(cy.$id('6').position(), cy.$id('7').position());
  await delay(0);
  assert.equal(layouts[1].incremental, true);
  assert.equal(layouts[1].fit, false);
  cy.nodes().positions((_, i) => ({ x: 40 * i, y: 40 * i }));
  sync(graph(9));
  assert.equal(layouts[2].incremental, false);
  assert.equal(layouts[2].fit, true);
});

test('canvas cancels queued incremental work on perspective switch and disposal', async (t) => {
  const { cy, sync, layouts, canvas } = mountGraph(t);
  sync(graph());
  cy.nodes().positions((_, i) => ({ x: i % 3, y: Math.floor(i / 3) }));
  sync(graph(7));
  sync(graph(7), 'notes');
  sync(graph(8), 'notes');
  canvas.dispose();
  await delay(0);
  assert.deepEqual(layouts.map((item) => item.signature), ['papers', 'notes']);
});

const model = { presetId: 'vision', vision: true, blockType: 'text', prompt: '  Fix OCR  ' };

test('repair uses original OCR for vision and previews against current edits before saving once', async () => {
  const session = new BlockVisualRepairSession('OCR', '前🍎原文后');
  const phases: string[] = [];
  const unsubscribe = session.subscribe(() => phases.push(session.getSnapshot().phase));
  await session.prepareCrop(async () => 'crop');
  await session.recognize(model, async (request) => {
    assert.equal(request.text, 'OCR');
    assert.equal(request.customPrompt, 'Fix OCR');
    assert.equal(request.imageDataUrl, 'crop');
    assert.equal(request.preferredPresetId, 'vision');
    return { reparsedText: '前🍏修订后' };
  });
  assert.deepEqual(session.getSnapshot().preview, {
    diff: { prefix: '前', removed: '🍎原文', added: '🍏修订', suffix: '后' },
    after: '前🍏修订后', source: 'image',
  });
  session.edit(' final ');
  assert.equal(await session.persist('save', false, async () => assert.fail()), false);
  const writes: string[] = [];
  const write = async (text: string) => { writes.push(text); };
  const saving = session.persist('save', true, write);
  assert.equal(await session.persist('save', true, write), false);
  assert.ok(await saving);
  unsubscribe();
  assert.deepEqual(writes, ['final']);
  assert.deepEqual(phases.slice(-5), ['recognizing', 'preview', 'editing', 'saving', 'saved']);
});

test('repair aborts stale crops and requests, ignores late results and supports immediate restart', async () => {
  const session = new BlockVisualRepairSession('OCR');
  let cropSignal: AbortSignal | undefined;
  const first = session.prepareCrop(async (signal) => {
    cropSignal = signal;
    return 'stale';
  });
  const blocked = session.recognize(model, async () => assert.fail());
  await Promise.all([first, session.prepareCrop(async () => 'fresh')]);
  assert.equal(await blocked, false);
  assert.ok(cropSignal?.aborted);
  assert.equal(session.getSnapshot().crop.dataUrl, 'fresh');
  let signal: AbortSignal | undefined;
  const old = session.recognize(model, async (request) => {
    signal = request.signal;
    return { reparsedText: 'old' };
  });
  session.stop();
  assert.ok(signal?.aborted);
  const next = session.recognize(model, async () => ({ reparsedText: 'new' }));
  assert.deepEqual(await Promise.all([old, next]), [false, true]);
  assert.equal(session.getSnapshot().draft, 'new');
  const late = session.recognize(model, async () => ({ reparsedText: 'late' }));
  session.dispose();
  assert.equal(await late, false);
  assert.equal(session.getSnapshot().draft, 'new');
});

test('failed vision never retries automatically, empty results preserve edits and storage errors are recoverable', async () => {
  const session = new BlockVisualRepairSession('OCR', 'edited');
  await session.prepareCrop(async () => 'crop');
  let calls = 0;
  await session.recognize(model, async () => {
    calls++;
    throw new Error('vision unavailable');
  });
  assert.equal(calls, 1);
  assert.equal(session.getSnapshot().failure?.action, 'image');
  await session.recognize(model, async () => ({ reparsedText: '  ' }));
  assert.equal(session.getSnapshot().failure?.action, 'empty');
  assert.equal(session.getSnapshot().draft, 'edited');
  await session.prepareCrop(async () => { throw new Error('bad PDF'); });
  assert.equal(session.getSnapshot().crop.status, 'unavailable');
  await session.recognize({ ...model, vision: false }, async (request) => {
    assert.equal(request.imageDataUrl, undefined);
    return { reparsedText: 'corrected' };
  });
  assert.equal(session.getSnapshot().preview?.source, 'text');
  assert.equal(await session.persist('save', true, async () => { throw new Error('disk'); }), false);
  assert.equal(session.getSnapshot().draft, 'corrected');
  assert.equal(session.getSnapshot().failure?.message, 'disk');
  assert.ok(await session.persist('save', true, async () => {}));
});

test('manual repair rejects empty saves and allows restore or delete after failure', async () => {
  for (const action of ['restore', 'delete'] as const) {
    const session = new BlockVisualRepairSession('');
    assert.equal(await session.persist('save', true, async () => assert.fail()), false);
    assert.equal(await session.recognize(model, async () => assert.fail()), false);
    await session.persist(action, true, async () => { throw new Error(action); });
    assert.equal(session.getSnapshot().failure?.action, action);
    assert.ok(await session.persist(action, true, async () => {}));
  }
});

const require = createRequire(import.meta.url);
const dom = new JSDOM('<!doctype html><html lang="en"><title>Settings</title><body><main></main></body></html>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only',
});
test.after(() => {
  stop();
  dom.window.close();
});

async function loadSettings() {
  for (const name of [
    'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement',
    'Event', 'MouseEvent', 'CustomEvent', 'localStorage', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver',
  ]) {
    Object.defineProperty(globalThis, name, {
      value: Reflect.get(dom.window, name), configurable: true, writable: true,
    });
  }
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { AuthorizedFoldersSection } from './src/app/settings/AuthorizedFoldersSection';
        export { BackupTransferSection } from './src/app/settings/BackupTransferSection';
        export { ConfirmHost } from './src/ui/confirmHost';
      `,
    },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'lucide-react'],
    define: { 'import.meta.hot': 'undefined', 'import.meta.url': JSON.stringify(import.meta.url) },
  });
  const mod = { exports: {} as Record<string, React.ComponentType<any>> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

let settings: Awaited<ReturnType<typeof loadSettings>>;
const english = (_zh: string, en: string) => en;
const chinese = (zh: string) => zh;

async function fixture(t: TestContext, invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>) {
  settings ??= await loadSettings();
  Reflect.set(dom.window, 'paperquay', { invoke, listen: () => () => {} });
  const { act, createElement, Fragment } = require('react') as typeof import('react');
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
  const container = document.querySelector('main')!;
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); });
  const render = async (section: string, l = english, active = true) => {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(settings[section], { active, l }),
      createElement(settings.ConfirmHost),
    )));
  };
  const button = (label: string, parent: ParentNode = document) => {
    const match = [...parent.querySelectorAll('button')].find((item) => item.textContent?.includes(label));
    assert.ok(match, 'Missing button ' + label);
    return match;
  };
  const click = async (element: HTMLElement) => { await act(async () => element.click()); };
  const password = async () => {
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type=password]')];
    assert.ok(inputs.length);
    await act(async () => {
      for (const input of inputs) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'fixture-password');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await click(document.querySelector<HTMLButtonElement>('form button[type=submit]')!);
  };
  const audit = async () => {
    dom.window.eval(axe.source);
    const engine = Reflect.get(dom.window, 'axe') as typeof axe;
    const result = await engine.run(container, {
      // jsdom has no computed canvas contrast. Dual-theme contrast runs in uiContrast.test.ts.
      rules: { 'color-contrast': { enabled: false } },
    });
    assert.deepEqual(Array.from(result.violations, (item) => item.id), []);
  };
  return { render, button, click, password, audit, container };
}

test('authorized folders load only when active, support retry, cancel and confirmed revoke with zero axe violations', async (t) => {
  const calls: unknown[] = [];
  const roots = [{ path: 'D:/Papers', access: 'readwrite' }, { path: 'D:/Notes', access: 'read' }];
  const { render, click, button, audit, container } = await fixture(t, async (cmd, args) => {
    calls.push([cmd, args]);
    if (calls.length === 1) throw new Error('offline');
    if (cmd === 'path_list_approved_roots') return { roots };
    return { revoked: true, roots: roots.slice(1) };
  });
  await render('AuthorizedFoldersSection', english, false);
  assert.equal(calls.length, 0);
  await render('AuthorizedFoldersSection');
  await click(button('Retry'));
  assert.deepEqual(calls[1], ['path_list_approved_roots', {}]);
  assert.match(container.textContent!, /Read and write/);
  await audit();
  await click(button('Revoke'));
  assert.match(document.body.textContent!, /regain access/);
  await click(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button, [role=alertdialog] button')[0]);
  assert.equal(calls.length, 2);
  await click(button('Revoke'));
  await click(button('Revoke', document.querySelector('[role=dialog], [role=alertdialog]')!));
  assert.deepEqual(calls[2], ['path_revoke_approved_root', { path: 'D:/Papers' }]);
  assert.doesNotMatch(container.textContent!, /Papers/);
  await render('AuthorizedFoldersSection', chinese);
  assert.match(container.textContent!, /已授权文件夹.*Notes.*只读.*撤销授权/);
  await audit();
});

test('backup UI sends independent MinerU flags and selective restore choices through the desktop bridge', async (t) => {
  const calls = new Map<string, Record<string, unknown>>();
  const { render, button, click, password, audit, container } = await fixture(t, async (cmd, args) => {
    calls.set(cmd, args);
    if (cmd === 'backup_select_destination' || cmd === 'backup_select_package') return 'sample.pqbackup';
    if (cmd === 'backup_select_library_dir') return 'D:/Restored';
    if (cmd === 'backup_import_inspect') return {
      ok: true, warnings: [], manifestSummary: {
        app: { version: '1' }, counts: {}, hasRag: true, hasDerived: true, totalBytes: 100,
      },
    };
    return { ok: true, bytes: 100, totalBytes: 100, entries: 1, warnings: [] };
  });
  await render('BackupTransferSection');
  await click(container.querySelector('summary')!);
  const text = button('MinerU text');
  const images = button('MinerU page images');
  assert.equal(text.getAttribute('aria-checked'), 'true');
  assert.equal(images.getAttribute('aria-checked'), 'false');
  await click(text);
  await click(images);
  await click(button('Export Backup Package'));
  await password();
  assert.partialDeepStrictEqual(calls.get('backup_export_start')!, {
    options: { includeMineruText: false, includeMineruImages: true },
  });
  await click(button('Import from Backup Package'));
  await password();
  const skips = [...container.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
  assert.deepEqual(skips.map((item) => item.checked), [false, false]);
  await click(skips[0]);
  await click(skips[1]);
  await audit();
  await click(button('Select Directory'));
  await click(button('Stage and Replace Local Data'));
  await click(button('Continue and Enter Password'));
  await password();
  assert.deepEqual(calls.get('backup_import_stage')?.options, { skipRag: true, skipMineruImages: true });
  await click(button('Import from Backup Package'));
  await password();
  assert.equal(container.querySelectorAll('input:checked').length, 0);
});

test('backup errors preserve structured codes and localize actionable guidance', async (t) => {
  let code = '';
  const { render, button, click, container } = await fixture(t, async (cmd) => {
    if (cmd === 'backup_select_destination') throw Object.assign(new Error('failure'), { code });
    return { warnings: [] };
  });
  for (const [value, en, zh] of [
    ['DB_SNAPSHOT_TIMEOUT', 'Pause indexing', '暂停索引'],
    ['FAT32_LIMIT', 'NTFS or exFAT', 'NTFS 或 exFAT'],
    ['DISK_FULL', 'Free space', '释放空间'],
    ['ENOSPC', 'Free space', '释放空间'],
  ]) {
    code = value;
    await render('BackupTransferSection');
    await click(button('Export Backup Package'));
    assert.ok(container.textContent?.includes(en));
    await render('BackupTransferSection', chinese);
    await click(button('一键导出备份包'));
    assert.ok(container.textContent?.includes(zh));
  }
});
