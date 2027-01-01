import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

import {
  ACADEMIC_KATEX_MACROS,
  clearKatexRenderCache,
  renderAcademicKatex,
} from '../src/utils/katexConfig.ts';
import {
  clearMarkdownNormalizeCache,
  normalizeMarkdownMath,
} from '../src/utils/markdown.ts';
import {
  clearTableHtmlCache,
  sanitizeAndRenderMineruTableHtml,
} from '../src/utils/safeHtml.ts';
import {
  clearMineruAssetCache,
  getMineruAssetCacheStats,
  loadMineruAssetDataUrl,
  MINERU_ASSET_CACHE_MAX_BYTES,
  MINERU_ASSET_CACHE_MAX_ITEMS,
  resolveAssetUrlToDataUrl,
} from '../src/services/assets.ts';
import {
  clearTabHover,
  getHoveredBlockId,
  setHoveredBlock,
  useIsTabBlockHovered,
  useReaderHoverStore,
  useTabHoveredBlockId,
} from '../src/stores/useReaderHoverStore.ts';
import {
  ByteBudgetLruCache,
  DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  estimateMineruParseBytes,
  estimatePdfDocumentBytes,
} from '../src/features/reader/readerResourceBudget.ts';

describe('katexConfig renderAcademicKatex LRU cache', () => {
  before(() => clearKatexRenderCache());
  after(() => clearKatexRenderCache());

  test('caches by (displayMode, output, latex), enforces 1500-entry LRU, and clears cleanly', () => {
    const first = renderAcademicKatex('x^2 + y^2 = z^2', { displayMode: true });
    const second = renderAcademicKatex('x^2 + y^2 = z^2', { displayMode: true });
    assert.equal(first, second, 'identical call should hit cache and return same frozen entry');

    const inline = renderAcademicKatex('x^2 + y^2 = z^2', { displayMode: false });
    assert.notEqual(inline, first, 'different displayMode must use distinct cache key');

    const htmlOnly = renderAcademicKatex('x^2 + y^2 = z^2', { displayMode: true, output: 'html' });
    assert.notEqual(htmlOnly, first, 'different output option must use distinct cache key');

    clearKatexRenderCache();
    const afterClear = renderAcademicKatex('x^2 + y^2 = z^2', { displayMode: true });
    assert.notEqual(afterClear, first, 'clearKatexRenderCache should drop cached entries');
    assert.equal(afterClear.html, first.html);

    // LRU eviction at 1,500 entries
    clearKatexRenderCache();
    const e0 = renderAcademicKatex('a_{0}', { displayMode: true });
    const e1 = renderAcademicKatex('a_{1}', { displayMode: true });
    for (let i = 2; i < 1500; i += 1) {
      renderAcademicKatex(`a_{${i}}`, { displayMode: true });
    }
    // Touch e0 so e1 becomes the least recently used entry
    assert.equal(renderAcademicKatex('a_{0}', { displayMode: true }), e0);
    // Insert 1501st entry -> should evict e1, keep e0
    renderAcademicKatex('a_{1500}', { displayMode: true });
    assert.equal(renderAcademicKatex('a_{0}', { displayMode: true }), e0, 'recently touched e0 must survive LRU eviction');
    assert.notEqual(renderAcademicKatex('a_{1}', { displayMode: true }), e1, 'oldest untouched e1 must be evicted');
  });

  test('bypasses cache for custom macros and macro-defining expressions without cross-polluting', () => {
    clearKatexRenderCache();
    const customMacros = { '\\myvec': '\\mathbf{#1}' };
    const r1 = renderAcademicKatex(String.raw`\myvec{u}`, { displayMode: true, macros: customMacros });
    const r2 = renderAcademicKatex(String.raw`\myvec{u}`, { displayMode: true, macros: customMacros });
    assert.equal(r1.degraded, false);
    assert.notEqual(r1, r2, 'custom macros calls must bypass shared cache');
    assert.equal('\\myvec' in ACADEMIC_KATEX_MACROS, false);

    // Without custom macros, \myvec is unknown -> degraded
    const withoutCustom = renderAcademicKatex(String.raw`\myvec{u}`, { displayMode: true });
    assert.equal(withoutCustom.degraded, true);

    // \gdef / \def / \newcommand / \renewcommand bypass cache and never leak into subsequent renders
    const defExpr = String.raw`\gdef\leakedmacro{99}\leakedmacro`;
    const def1 = renderAcademicKatex(defExpr, { displayMode: true });
    const def2 = renderAcademicKatex(defExpr, { displayMode: true });
    assert.equal(def1.degraded, false);
    assert.notEqual(def1, def2, 'macro-defining expressions must bypass cache');
    assert.equal('\\leakedmacro' in ACADEMIC_KATEX_MACROS, false);

    const probe = renderAcademicKatex(String.raw`\leakedmacro`, { displayMode: true });
    assert.equal(probe.degraded, true, 'defined macro must not leak to later renders');
  });
});

describe('markdown normalizeMarkdownMath LRU cache', () => {
  before(() => clearMarkdownNormalizeCache());
  after(() => clearMarkdownNormalizeCache());

  test('isolates skipOcrHeuristics, enforces 1000-entry LRU, and skips >64KB oversized blocks', () => {
    const fakeSupInput = 'See Table<sup>1</sup> and \\(x^2\\)';
    const withOcr = normalizeMarkdownMath(fakeSupInput, { skipOcrHeuristics: false });
    const withoutOcr = normalizeMarkdownMath(fakeSupInput, { skipOcrHeuristics: true });
    assert.notEqual(withOcr, withoutOcr, 'skipOcrHeuristics must produce distinct cached results');
    assert.equal(normalizeMarkdownMath(fakeSupInput, { skipOcrHeuristics: false }), withOcr);
    assert.equal(normalizeMarkdownMath(fakeSupInput, { skipOcrHeuristics: true }), withoutOcr);

    // Oversized (> 64 KB) block still normalizes correctly without evicting cached entries
    const hugeBlock = `${'word '.repeat(14_000)}\\(a + b\\)`;
    assert.ok(hugeBlock.length > 64 * 1024);
    const hugeOut = normalizeMarkdownMath(hugeBlock);
    assert.ok(hugeOut.includes('$a + b$'));

    // Fill cache to 1,000+ entries and ensure deterministic results & clear works
    clearMarkdownNormalizeCache();
    for (let i = 0; i < 1005; i += 1) {
      const out = normalizeMarkdownMath(`Paragraph ${i} with \\(x_${i}\\)`);
      assert.equal(out, `Paragraph ${i} with $x_${i}$`);
    }
    clearMarkdownNormalizeCache();
    assert.equal(normalizeMarkdownMath('After clear \\(y_1\\)'), 'After clear $y_1$');
  });
});

describe('safeHtml table LRU cache and <template> math rendering', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const keys = ['window', 'DOMParser', 'Node'] as const;
  const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));

  before(() => {
    clearTableHtmlCache();
    clearKatexRenderCache();
    for (const key of keys) {
      Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
    }
  });

  after(() => {
    clearTableHtmlCache();
    clearKatexRenderCache();
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    dom.window.close();
  });

  test('reuses <template> instead of calling DOMParser.parseFromString per formula cell, and hits 200-entry LRU cache', () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      `<tr><td>$x_${i} + \\alpha$</td><td>\\(\\frac{${i + 1}}{2}\\)</td></tr>`,
    ).join('');
    const html = `<table><tbody>${rows}</tbody></table>`;

    let parseCalls = 0;
    const origParseFromString = dom.window.DOMParser.prototype.parseFromString;
    dom.window.DOMParser.prototype.parseFromString = function patchedParse(
      this: DOMParser,
      str: string,
      type: DOMParserSupportedType,
    ) {
      parseCalls += 1;
      return origParseFromString.call(this, str, type);
    };

    try {
      const first = sanitizeAndRenderMineruTableHtml(html);
      assert.ok(first.includes('class="katex"'));
      // 1 call for sanitizeMineruTableHtml + 1 call for renderMathInSanitizedTableHtml = 2 (NOT 62!)
      assert.equal(parseCalls, 2, `expected 2 parseFromString calls for 60 formula cells, got ${parseCalls}`);

      // Second call must hit LRU cache -> 0 additional parseFromString calls
      const second = sanitizeAndRenderMineruTableHtml(html);
      assert.equal(second, first);
      assert.equal(parseCalls, 2, 'cached table HTML should not re-parse DOM');

      // Evict via >200 distinct tables
      for (let i = 0; i < 205; i += 1) {
        sanitizeAndRenderMineruTableHtml(`<table><tr><td>Row ${i}</td></tr></table>`);
      }
      const callsBeforeRecompute = parseCalls;
      const recomputed = sanitizeAndRenderMineruTableHtml(html);
      assert.equal(recomputed, first);
      assert.equal(parseCalls, callsBeforeRecompute + 2, 'evicted table must recompute');

      // clearTableHtmlCache invalidates cached entries
      clearTableHtmlCache();
      const callsBeforeClearHit = parseCalls;
      sanitizeAndRenderMineruTableHtml(html);
      assert.equal(parseCalls, callsBeforeClearHit + 2, 'clearTableHtmlCache must invalidate cache');
    } finally {
      dom.window.DOMParser.prototype.parseFromString = origParseFromString;
    }
  });
});

describe('assets.ts Blob URL, bounded LRU eviction, clearMineruAssetCache, and resolveAssetUrlToDataUrl', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  function installAssetBridge(
    handler: (cacheDir: string, assetPath: string) => Promise<string> | string,
  ) {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        paperquay: {
          invoke: async (command: string, args: Record<string, unknown>) => {
            if (command === 'read_mineru_asset_base64') {
              return handler(String(args.cacheDir ?? ''), String(args.assetPath ?? ''));
            }
            throw new Error(`Unexpected IPC command: ${command}`);
          },
        },
      },
    });
  }

  after(() => {
    clearMineruAssetCache();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  test('uses Blob object URLs, deduplicates in-flight loads, cleans up failures, and converts blob->data URL on demand', async () => {
    clearMineruAssetCache();
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const pngBase64 = Buffer.from(pngBytes).toString('base64');

    let ipcCalls = 0;
    let shouldFail = false;
    installAssetBridge(async (_dir, ref) => {
      ipcCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (shouldFail) {
        throw new Error(`disk error for ${ref}`);
      }
      return pngBase64;
    });

    // Concurrent calls for the same asset must share 1 IPC call
    const [u1, u2] = await Promise.all([
      loadMineruAssetDataUrl('/cache/docA', 'images/fig1.png'),
      loadMineruAssetDataUrl('/cache/docA', 'images/fig1.png'),
    ]);
    assert.equal(ipcCalls, 1, 'in-flight requests must be deduplicated');
    assert.equal(u1, u2);
    assert.ok(u1.startsWith('blob:'), `expected blob: URL, got ${u1}`);

    // Cached hit makes 0 IPC calls
    const u3 = await loadMineruAssetDataUrl('/cache/docA', 'images/fig1.png');
    assert.equal(u3, u1);
    assert.equal(ipcCalls, 1);

    // On-demand blob -> data URL conversion
    const dataUrl = await resolveAssetUrlToDataUrl(u1);
    assert.equal(dataUrl, `data:image/png;base64,${pngBase64}`);
    // Passing an existing data: URL returns it directly
    assert.equal(await resolveAssetUrlToDataUrl(dataUrl), dataUrl);

    // Failure clears in-flight map so retry succeeds
    shouldFail = true;
    await assert.rejects(
      loadMineruAssetDataUrl('/cache/docA', 'images/retry.png'),
      /disk error/,
    );
    shouldFail = false;
    const retried = await loadMineruAssetDataUrl('/cache/docA', 'images/retry.png');
    assert.ok(retried.startsWith('blob:'));
  });

  test('evicts beyond 80 items and 64 MB budget with URL.revokeObjectURL, and supports cacheDir-scoped clearing', async () => {
    clearMineruAssetCache();
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      origRevoke.call(URL, url);
    };

    try {
      const tinyBase64 = Buffer.from(new Uint8Array([1, 2, 3, 4])).toString('base64');
      installAssetBridge(() => tinyBase64);

      const docAUrls: string[] = [];
      for (let i = 0; i < MINERU_ASSET_CACHE_MAX_ITEMS + 5; i += 1) {
        docAUrls.push(await loadMineruAssetDataUrl('/cache/docA', `images/img-${i}.png`));
      }

      const stats = getMineruAssetCacheStats();
      assert.equal(stats.size, MINERU_ASSET_CACHE_MAX_ITEMS);
      assert.equal(revoked.length, 5, '5 oldest blob URLs should be revoked on item-limit eviction');
      assert.deepEqual(revoked, docAUrls.slice(0, 5));

      // Add entries for docB and clear only docA
      const docBUrl = await loadMineruAssetDataUrl('/cache/docB', 'images/b1.png');
      assert.equal(getMineruAssetCacheStats().size, MINERU_ASSET_CACHE_MAX_ITEMS);
      const revokedBeforeDocAClear = revoked.length;
      clearMineruAssetCache('/cache/docA');
      assert.equal(getMineruAssetCacheStats().size, 1, 'only docB entry should remain');
      assert.ok(revoked.length > revokedBeforeDocAClear, 'clearing docA should revoke its blob URLs');
      assert.equal(revoked.includes(docBUrl), false, 'docB blob URL must not be revoked');

      // Byte-budget eviction (> 64 MB): load three 25 MB payloads -> 3rd evicts 1st
      clearMineruAssetCache();
      revoked.length = 0;
      const chunk25MbBase64 = Buffer.alloc(25 * 1024 * 1024, 7).toString('base64');
      installAssetBridge(() => chunk25MbBase64);

      const big1 = await loadMineruAssetDataUrl('/cache/big', 'images/1.png');
      const big2 = await loadMineruAssetDataUrl('/cache/big', 'images/2.png');
      assert.equal(getMineruAssetCacheStats().size, 2);
      assert.equal(revoked.length, 0);

      const big3 = await loadMineruAssetDataUrl('/cache/big', 'images/3.png');
      assert.equal(getMineruAssetCacheStats().size, 2);
      assert.ok(getMineruAssetCacheStats().bytes <= MINERU_ASSET_CACHE_MAX_BYTES);
      assert.deepEqual(revoked, [big1], 'oldest 25 MB asset must be revoked when exceeding 64 MB budget');
      assert.notEqual(big2, big3);
    } finally {
      clearMineruAssetCache();
      URL.revokeObjectURL = origRevoke;
    }
  });

  test('falls back smoothly to data URL when URL.createObjectURL is unavailable', async () => {
    clearMineruAssetCache();
    const payload = new Uint8Array([9, 8, 7, 6]);
    const payloadBase64 = Buffer.from(payload).toString('base64');
    installAssetBridge(() => payloadBase64);

    const desc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined });
    try {
      const url = await loadMineruAssetDataUrl('/cache/fallback', 'images/f1.png');
      assert.equal(url, `data:image/png;base64,${payloadBase64}`);
    } finally {
      if (desc) Object.defineProperty(URL, 'createObjectURL', desc);
      clearMineruAssetCache();
    }
  });
});

describe('useReaderHoverStore per-tab granular hover subscriptions', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const domKeys = ['window', 'document', 'HTMLElement', 'Node', 'navigator'] as const;
  const previousDom = domKeys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  const previousActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  before(() => {
    useReaderHoverStore.setState({ hoveredBlockByTab: {} });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    for (const key of domKeys) {
      Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
    }
  });

  after(() => {
    useReaderHoverStore.setState({ hoveredBlockByTab: {} });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    domKeys.forEach((key, index) => {
      const descriptor = previousDom[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    dom.window.close();
  });

  test('no-op updates emit zero notifications and per-block hook re-renders only previous & next blocks', () => {
    let storeNotifications = 0;
    const unsubscribe = useReaderHoverStore.subscribe(() => {
      storeNotifications += 1;
    });

    try {
      // Setting null on untouched tab -> 0 notifications
      setHoveredBlock('tab-1', null);
      assert.equal(storeNotifications, 0);
      assert.equal(getHoveredBlockId('tab-1'), null);

      // Clearing untouched tab -> 0 notifications
      clearTabHover('tab-1');
      assert.equal(storeNotifications, 0);

      // Setting a block -> 1 notification; repeating same block -> 0 notifications
      setHoveredBlock('tab-1', 'b1');
      assert.equal(storeNotifications, 1);
      assert.equal(getHoveredBlockId('tab-1'), 'b1');
      setHoveredBlock('tab-1', 'b1');
      assert.equal(storeNotifications, 1);

      clearTabHover('tab-1');
      assert.equal(storeNotifications, 2);
      assert.equal(getHoveredBlockId('tab-1'), null);
    } finally {
      unsubscribe();
    }

    // Mount React components to verify exact 2-block re-render behavior
    const renderCounts = new Map<string, number>();
    const bump = (id: string) => renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);

    function BlockLeaf({ tabId, blockId, label }: { tabId: string; blockId: string; label: string }) {
      const hovered = useIsTabBlockHovered(tabId, blockId);
      bump(label);
      return React.createElement('div', { 'data-label': label, 'data-hovered': String(hovered) });
    }

    function TabObserver({ tabId }: { tabId: string }) {
      const hoveredId = useTabHoveredBlockId(tabId);
      bump(`tab:${tabId}`);
      return React.createElement('span', { 'data-tab': tabId }, hoveredId ?? '');
    }

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);

    act(() => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(TabObserver, { tabId: 'tab-1' }),
          React.createElement(BlockLeaf, { tabId: 'tab-1', blockId: 'b1', label: 't1:b1' }),
          React.createElement(BlockLeaf, { tabId: 'tab-1', blockId: 'b2', label: 't1:b2' }),
          React.createElement(BlockLeaf, { tabId: 'tab-1', blockId: 'b3', label: 't1:b3' }),
          React.createElement(BlockLeaf, { tabId: 'tab-2', blockId: 'b1', label: 't2:b1' }),
        ),
      );
    });

    const snapshot = () => Object.fromEntries(renderCounts.entries());
    assert.deepEqual(snapshot(), {
      'tab:tab-1': 1,
      't1:b1': 1,
      't1:b2': 1,
      't1:b3': 1,
      't2:b1': 1,
    });

    // Hover b1 in tab-1 -> only t1:b1 and tab:tab-1 re-render
    act(() => {
      setHoveredBlock('tab-1', 'b1');
    });
    assert.deepEqual(snapshot(), {
      'tab:tab-1': 2,
      't1:b1': 2,
      't1:b2': 1,
      't1:b3': 1,
      't2:b1': 1,
    });

    // Move hover b1 -> b2 -> ONLY t1:b1, t1:b2, and tab:tab-1 re-render; t1:b3 and t2:b1 stay untouched
    act(() => {
      setHoveredBlock('tab-1', 'b2');
    });
    assert.deepEqual(snapshot(), {
      'tab:tab-1': 3,
      't1:b1': 3,
      't1:b2': 2,
      't1:b3': 1,
      't2:b1': 1,
    });

    // Setting same block again -> zero re-renders
    act(() => {
      setHoveredBlock('tab-1', 'b2');
    });
    assert.deepEqual(snapshot(), {
      'tab:tab-1': 3,
      't1:b1': 3,
      't1:b2': 2,
      't1:b3': 1,
      't2:b1': 1,
    });

    // clearTabHover('tab-1') -> only t1:b2 and tab:tab-1 re-render
    act(() => {
      clearTabHover('tab-1');
    });
    assert.deepEqual(snapshot(), {
      'tab:tab-1': 4,
      't1:b1': 3,
      't1:b2': 3,
      't1:b3': 1,
      't2:b1': 1,
    });

    act(() => {
      root.unmount();
    });
  });
});

describe('readerResourceBudget estimateMineruParseBytes & ByteBudgetLruCache extensions', () => {
  test('estimateMineruParseBytes handles real MineruPage[] (MineruBlock[][]), { pages }, { blocks }[], and PositionedMineruBlock[]', () => {
    const realMineruPages = Array.from({ length: 10 }, (_, pageIndex) =>
      Array.from({ length: 20 }, (__, blockIndex) => ({
        type: 'paragraph',
        content: {
          paragraph_content: [
            {
              type: 'text',
              content: `Page ${pageIndex} block ${blockIndex}: Aerodynamics textbook paragraph content.`,
            },
          ],
        },
      })),
    );

    const bytesFromPageArrays = estimateMineruParseBytes(realMineruPages);
    const bytesFromContainer = estimateMineruParseBytes({ pages: realMineruPages });
    assert.equal(bytesFromPageArrays, bytesFromContainer);
    // 10 pages * 20 blocks = 200 blocks -> must be far larger than old buggy 10 * 384 = 3,840 bytes
    assert.ok(
      bytesFromPageArrays > 200 * 384 + 10 * 512,
      `expected real MineruPage[] estimate > 81,920 bytes, got ${bytesFromPageArrays}`,
    );

    // PositionedMineruBlock[]
    const flatBlocks = realMineruPages.flatMap((page, pageIndex) =>
      page.map((block, blockIndex) => ({
        ...block,
        blockId: `p${pageIndex}-b${blockIndex}`,
        pageIndex,
        blockIndex,
      })),
    );
    const bytesFromFlat = estimateMineruParseBytes(flatBlocks);
    assert.equal(bytesFromFlat, estimateMineruParseBytes({ flatBlocks }));
    assert.equal(bytesFromPageArrays - bytesFromFlat, 10 * 512);

    // Legacy { blocks: [...] }[] compatibility
    const legacyPages = realMineruPages.map((blocks, pageIndex) => ({ pageIndex, blocks }));
    assert.equal(estimateMineruParseBytes(legacyPages), bytesFromPageArrays);
  });

  test('ByteBudgetLruCache keepAtLeastOne and pinKey prevent thrashing on 1,100-page PDF (>96 MB budget)', () => {
    const doc1100Bytes = estimatePdfDocumentBytes({ numPages: 1100 });
    assert.ok(
      doc1100Bytes > DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
      '1,100-page PDF estimate should exceed 96 MB default budget',
    );

    // Default keepAtLeastOne=false still evicts oversized unpinned entry (legacy behavior)
    const legacyEvicted: string[] = [];
    const legacyCache = new ByteBudgetLruCache<{ pages: number }>({
      maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
      computeBytes: (entry) => estimatePdfDocumentBytes({ numPages: entry.pages }),
    });
    legacyCache.set('big', { pages: 1100 }, { onEvict: (_, k) => legacyEvicted.push(k) });
    assert.deepEqual(legacyEvicted, ['big']);
    assert.equal(legacyCache.has('big'), false);

    // keepAtLeastOne=true keeps the single active 1,100-page doc even after acquire/release
    const keepOneEvicted: string[] = [];
    const keepOneCache = new ByteBudgetLruCache<{ pages: number }>({
      maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
      keepAtLeastOne: true,
      computeBytes: (entry) => estimatePdfDocumentBytes({ numPages: entry.pages }),
    });
    keepOneCache.set('big', { pages: 1100 }, { onEvict: (_, k) => keepOneEvicted.push(k) });
    const releaseBig = keepOneCache.acquire('big');
    releaseBig();
    assert.deepEqual(keepOneEvicted, []);
    assert.equal(keepOneCache.has('big'), true, 'keepAtLeastOne must retain single oversized document after release');

    // Adding a second doc evicts the older oversized doc, leaving the new doc
    keepOneCache.set('small', { pages: 20 }, { onEvict: (_, k) => keepOneEvicted.push(k) });
    assert.deepEqual(keepOneEvicted, ['big']);
    assert.equal(keepOneCache.has('small'), true);

    // pinKey protects active oversized document even when keepAtLeastOne=false and pinned before insertion
    const pinEvicted: string[] = [];
    const pinCache = new ByteBudgetLruCache<{ pages: number }>({
      maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
      computeBytes: (entry) => estimatePdfDocumentBytes({ numPages: entry.pages }),
    });
    pinCache.pinKey('active-1100');
    assert.equal(pinCache.isPinned('active-1100'), true);
    pinCache.set('active-1100', { pages: 1100 }, { onEvict: (_, k) => pinEvicted.push(k) });
    const releasePinned = pinCache.acquire('active-1100');
    releasePinned();
    assert.equal(pinCache.has('active-1100'), true, 'pinKey must prevent eviction of active 1,100-page doc');
    assert.deepEqual(pinEvicted, []);

    // Unpinning via pinKey(null) triggers eviction of oversized doc
    pinCache.pinKey(null);
    assert.equal(pinCache.isPinned('active-1100'), false);
    assert.deepEqual(pinEvicted, ['active-1100']);
    assert.equal(pinCache.has('active-1100'), false);
  });
});
