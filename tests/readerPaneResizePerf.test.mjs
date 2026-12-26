import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { launchPaperQuay } from './support/electronCdp.mjs';

const require = createRequire(import.meta.url);
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

const ENABLED = process.env.PAPERQUAY_PERF === '1';
const DRAG_DURATION_MS = 1400;
const DRAG_AMPLITUDE = 125;
const ROUNDS = 3;
const VIEWPORT = { width: 1440, height: 922 };
const ASSISTANT_PANEL_WIDTH = 520;
const ASSISTANT_STORAGE_KEY = 'paper-reader-assistant-panel-width-v1';
const PANE_RATIO_STORAGE_KEY = 'paper-reader-pane-ratio-v2';

const PAGE_COUNT = 30;
const BLOCKS_PER_PAGE = 16;
const MESSAGE_COUNT = 48;
const HTML_IFRAMES = 20;

const PERF_HOOK_SCRIPT = String.raw`
(() => {
  const perf = {
    pdfDrawCalls: 0,
    iframeLoads: 0,
    blockMeasures: 0,
    reactCommits: 0,
    heatmapEvents: [],
    libraryEvents: [],
    storageWrites: [],
  };
  let snapshotGeometryRead = false;
  Object.defineProperty(window, '__pqReaderPerf', {
    value: perf,
    configurable: true,
  });

  let rendererId = 0;
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
    configurable: true,
    value: {
      supportsFiber: true,
      renderers: new Map(),
      inject() {
        rendererId += 1;
        this.renderers.set(rendererId, {});
        return rendererId;
      },
      onCommitFiberRoot() {
        perf.reactCommits += 1;
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
    },
  });
  const originalSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function setItem(key, value) {
    perf.storageWrites.push(String(key));
    return originalSetItem.apply(this, arguments);
  };

  document.addEventListener('load', (event) => {
    if (event.target instanceof HTMLIFrameElement) {
      perf.iframeLoads += 1;
    }
  }, true);
  window.addEventListener('paperquay:reading-heatmap-updated', () => {
    perf.heatmapEvents.push(Math.round(performance.now()));
  });
  for (const eventName of [
    'paperquay:library-reading-updated',
    'paperquay:native-paper-updated',
    'paperquay:native-summary-updated',
    'paperquay:native-mineru-status-updated',
  ]) {
    window.addEventListener(eventName, () => {
      perf.libraryEvents.push({ eventName, atMs: Math.round(performance.now()) });
    });
  }

  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (!snapshotGeometryRead && this instanceof Element && this.matches('[data-block-id]')) {
      perf.blockMeasures += 1;
    }
    return originalRect.apply(this, arguments);
  };

  const contextMethods = [
    'drawImage',
    'fillRect',
    'strokeRect',
    'fillText',
    'strokeText',
    'putImageData',
    'fill',
    'stroke',
  ];
  for (const constructorName of ['CanvasRenderingContext2D', 'OffscreenCanvasRenderingContext2D']) {
    const Context = window[constructorName];
    if (!Context || !Context.prototype) continue;
    for (const methodName of contextMethods) {
      const original = Context.prototype[methodName];
      if (typeof original !== 'function') continue;
      try {
        Object.defineProperty(Context.prototype, methodName, {
          configurable: true,
          writable: true,
          value: function instrumentedCanvasDraw() {
            const canvas = this.canvas;
            const belongsToPdf = !canvas || typeof canvas.closest !== 'function'
              || Boolean(canvas.closest('.pdfViewer'));
            if (belongsToPdf) perf.pdfDrawCalls += 1;
            return original.apply(this, arguments);
          },
        });
      } catch {
        // 某些 Chromium 构建不允许重定义只读方法；仍保留其余可观察计数。
      }
    }
  }

  const snapshot = () => {
    snapshotGeometryRead = true;
    try {
      const resizingRoot = document.querySelector('[data-pane-resizing]');
      const readerLayout = document.querySelector('[data-reader-layout]');
      const readerPane = readerLayout?.querySelector('.reader-left-pane');
      const readerGuide = readerLayout?.querySelector('[data-reader-split-guide]');
      const page = readerPane?.querySelector('.page');
      const pdfViewer = readerPane?.querySelector('.pdfViewer');
      const assistantPane = document.querySelector(
        '[data-assistant-pane-size]:not([data-assistant-content-size])',
      );
      const assistantContent = document.querySelector('[data-assistant-content-size]');
      const assistantSeparator = document.querySelector('[data-assistant-resize-separator]');
      const assistantFill = document.querySelector('[data-assistant-resize-fill]');
      const assistantActivityRail = assistantPane?.nextElementSibling;
      const assistantPaneWidth = assistantPane && assistantActivityRail && assistantSeparator
        ? assistantActivityRail.getBoundingClientRect().left -
          assistantSeparator.getBoundingClientRect().right
        : assistantPane?.getBoundingClientRect().width ?? 0;
      const blockScroller = document.querySelector('[data-block-viewer-scroll]');
      let firstVisibleBlockId = null;
      if (blockScroller) {
        const scrollerRect = blockScroller.getBoundingClientRect();
        const first = [...document.querySelectorAll('[data-block-id]')]
          .find((element) => element.getBoundingClientRect().bottom > scrollerRect.top + 1);
        firstVisibleBlockId = first?.getAttribute('data-block-id') ?? null;
      }
      return {
        ...perf,
        heatmapEvents: [...perf.heatmapEvents],
        libraryEvents: perf.libraryEvents.map((entry) => ({ ...entry })),
        storageWrites: [...perf.storageWrites],
        bodyResizing: document.body.classList.contains('pq-resizing'),
        resizeKind: resizingRoot?.getAttribute('data-pane-resizing') ?? null,
        layoutWidth: document.querySelector('[data-reader-layout]')?.getBoundingClientRect().width ?? 0,
        readingPaneWidth: readerPane?.getBoundingClientRect().width ?? 0,
        readingGuideTransform: readerGuide?.style.transform ?? '',
        readingGuideRatio: readerGuide?.getAttribute('data-preview-ratio') ?? '',
        assistantPaneWidth,
        assistantContentWidth: assistantContent?.getBoundingClientRect().width ?? 0,
        assistantFillTransform: assistantFill?.style.transform ?? '',
        pageWidth: page?.getBoundingClientRect().width ?? 0,
        iframeCount: document.querySelectorAll('iframe[title="HTML answer preview"]').length,
        mountedBlocks: document.querySelectorAll('[data-block-id]').length,
        firstVisibleBlockId,
        pdfPreviewMode: pdfViewer?.getAttribute('data-pdf-resize-preview') ?? null,
        pdfTransform: pdfViewer?.style.transform ?? null,
      };
    } finally {
      snapshotGeometryRead = false;
    }
  };

  window.__pqPerfReset = () => {
    perf.pdfDrawCalls = 0;
    perf.iframeLoads = 0;
    perf.blockMeasures = 0;
    perf.reactCommits = 0;
    perf.heatmapEvents.length = 0;
    perf.libraryEvents.length = 0;
    perf.storageWrites.length = 0;
  };
  window.__pqPerfSnapshot = snapshot;
  window.__pqWaitForPdfIdle = async (quietMs = 400, maxWaitMs = 15_000) => {
    const startedAt = performance.now();
    let lastDrawCalls = perf.pdfDrawCalls;
    let quietSince = startedAt;
    while (performance.now() - startedAt < maxWaitMs) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const now = performance.now();
      if (perf.pdfDrawCalls !== lastDrawCalls) {
        lastDrawCalls = perf.pdfDrawCalls;
        quietSince = now;
      }
      if (now - quietSince >= quietMs) {
        return { quiet: true, waitedMs: Math.round(now - startedAt), drawCalls: lastDrawCalls };
      }
    }
    return { quiet: false, waitedMs: Math.round(performance.now() - startedAt), drawCalls: lastDrawCalls };
  };

  window.__pqMeasureIdle = async (durationMs) => {
    const frames = [];
    const startedAt = performance.now();
    let last = startedAt;
    await new Promise((resolve) => {
      const tick = (now) => {
        frames.push(now - last);
        last = now;
        if (now - startedAt < durationMs) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    return { frames, elapsedMs: performance.now() - startedAt };
  };

  window.__pqMeasureDrag = async ({ selector, durationMs, amplitude }) => {
    const separator = document.querySelector(selector);
    if (!separator) throw new Error('Missing resize separator: ' + selector);
    const rect = separator.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = Math.max(rect.top + 20, Math.min(window.innerHeight - 40, rect.top + rect.height / 2));
    const before = snapshot();
    separator.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerId: 41,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX: startX,
      clientY: startY,
    }));
    window.__pqPerfReset();

    const frames = [];
    const startedAt = performance.now();
    let last = startedAt;
    let interval = 0;
    let frame = 0;
    let lastX = startX;

    return await new Promise((resolve, reject) => {
      const finish = () => {
        clearInterval(interval);
        cancelAnimationFrame(frame);
        try {
          lastX = startX + Math.sin(Math.PI * 1.5) * amplitude;
          window.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 41,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: lastX,
            clientY: startY,
          }));
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              try {
                const beforeUp = snapshot();
                window.dispatchEvent(new PointerEvent('pointerup', {
                  bubbles: true,
                  cancelable: true,
                  pointerId: 41,
                  pointerType: 'mouse',
                  isPrimary: true,
                  button: 0,
                  buttons: 0,
                  clientX: lastX,
                  clientY: startY,
                }));
                resolve({
                  frames,
                  elapsedMs: performance.now() - startedAt,
                  beforeUp,
                  before,
                });
              } catch (error) {
                reject(error);
              }
            });
          });
        } catch (error) {
          reject(error);
        }
      };

      const tick = (now) => {
        frames.push(now - last);
        last = now;
        if (now - startedAt < durationMs) {
          frame = requestAnimationFrame(tick);
        } else {
          finish();
        }
      };
      frame = requestAnimationFrame(tick);

      interval = setInterval(() => {
        try {
          const elapsed = performance.now() - startedAt;
          if (elapsed >= durationMs) return;
          const progress = elapsed / durationMs;
          const offset = Math.sin(progress * Math.PI * 1.5) * amplitude;
          lastX = startX + offset;
          window.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 41,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: lastX,
            clientY: startY,
          }));
        } catch (error) {
          clearInterval(interval);
          cancelAnimationFrame(frame);
          reject(error);
        }
      }, 8);
    });
  };
})();
`;

function round(value, digits = 1) {
  return Number(Number(value).toFixed(digits));
}

function median(values) {
  const sorted = [...values].filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, ratio) {
  const sorted = [...values].filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function frameStats(frames) {
  const measured = frames.slice(1);
  return {
    frames: measured.length,
    p50Ms: round(median(measured), 2),
    p95Ms: round(percentile(measured, 0.95), 2),
    maxMs: round(Math.max(0, ...measured), 2),
    over25ms: measured.filter((value) => value > 25).length,
    over50ms: measured.filter((value) => value > 50).length,
  };
}

async function createFixturePdf(outputPath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let pageIndex = 0; pageIndex < PAGE_COUNT; pageIndex += 1) {
    const page = doc.addPage([595, 842]);
    page.drawText(`PaperQuay Resize Performance Fixture - Page ${pageIndex + 1}`, {
      x: 48,
      y: 790,
      size: 16,
      font: bold,
      color: rgb(0.08, 0.12, 0.2),
    });
    for (let line = 0; line < 36; line += 1) {
      page.drawText(
        `Section ${pageIndex + 1}.${line + 1}  deterministic dense text for PDF.js pane resize measurement`,
        {
          x: 48,
          y: 755 - line * 19,
          size: 9.5,
          font,
          color: rgb(0.15, 0.18, 0.24),
        },
      );
    }
  }
  await fs.writeFile(outputPath, await doc.save());
}

function buildMineruFixture() {
  const pages = [];
  for (let pageIndex = 0; pageIndex < PAGE_COUNT; pageIndex += 1) {
    const blocks = [];
    for (let index = 0; index < BLOCKS_PER_PAGE; index += 1) {
      const absoluteIndex = pageIndex * BLOCKS_PER_PAGE + index;
      const y0 = 24 + index * 56;
      const bbox = [36, y0, 960, Math.min(990, y0 + 48)];
      if (index === 0) {
        blocks.push({
          type: 'title',
          content: {
            title_content: [{
              type: 'text',
              content: `${pageIndex + 1} Results and analysis`,
            }],
            level: 2,
          },
          bbox,
        });
      } else if (index % 5 === 0) {
        blocks.push({
          type: 'equation',
          content: {
            math_content: `q_${absoluteIndex}=\\sum_{i=1}^{n} a_i b_i + \\frac{x^2}{2}`,
          },
          bbox,
        });
      } else if (index % 7 === 0) {
        blocks.push({
          type: 'table',
          content: {
            table_caption: [`Table ${pageIndex + 1}-${index}`],
            table_body: `<table><tr><th>Case</th><th>Value</th><th>Error</th></tr><tr><td>${pageIndex + 1}-${index}</td><td>${(1.2 + index / 10).toFixed(2)}</td><td>0.001</td></tr></table>`,
          },
          bbox,
        });
      } else {
        blocks.push({
          type: 'paragraph',
          content: {
            paragraph_content: [
              { type: 'text', content: `Paragraph ${absoluteIndex} keeps dense inline math` },
              { type: 'equation_inline', content: `\\alpha_${index}+\\beta_${index}` },
              { type: 'text', content: ' and a second relation ' },
              { type: 'equation_inline', content: `\\lambda_{${absoluteIndex}}=\\frac{p}{q}` },
              {
                type: 'text',
                content: '. Repeated academic prose exercises line wrapping, table layout, citations [S1], and block height measurement without hiding content.',
              },
            ],
          },
          bbox,
        });
      }
    }
    pages.push(blocks);
  }
  return pages;
}

function buildQaSession(workspaceId) {
  const createdAt = Date.now() - 10 * 60_000;
  const messages = [];
  let htmlAnswerIndex = 0;
  for (let index = 0; index < MESSAGE_COUNT; index += 1) {
    const assistant = index % 2 === 1;
    const messageId = `perf-message-${index}`;
    if (!assistant) {
      messages.push({
        id: messageId,
        role: 'user',
        content: `Question ${index / 2 + 1}: compare the reported aerodynamic coefficients and explain the result.`,
        createdAt: createdAt + index * 1000,
      });
      continue;
    }

    const assistantIndex = Math.floor(index / 2);
    if (assistantIndex % 5 === 0) {
      const fragments = Array.from({ length: 4 }, (_value, fragmentIndex) => (
        `<div><style>h3{margin:0 0 8px;color:#0f766e}p{margin:4px 0}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:6px;text-align:left}</style>` +
        `<h3>HTML Answer ${htmlAnswerIndex + 1}.${fragmentIndex + 1}</h3>` +
        `<table><tr><th>Metric</th><th>Value</th><th>Note</th></tr>` +
        `<tr><td>Coefficient</td><td>${(0.41 + fragmentIndex * 0.07).toFixed(2)}</td><td>Computed from the deterministic fixture</td></tr></table>` +
        `<p>Detailed interpretation for the visible and offscreen chat history. Cite [S1].</p></div>`
      )).join('');
      htmlAnswerIndex += 1;
      messages.push({
        id: messageId,
        role: 'assistant',
        renderMode: 'html',
        content: fragments,
        createdAt: createdAt + index * 1000,
      });
    } else {
      messages.push({
        id: messageId,
        role: 'assistant',
        content:
          `### Answer ${assistantIndex + 1}\n\n` +
          `The reported value is $c_${assistantIndex}=${(0.3 + assistantIndex / 100).toFixed(2)}$ with uncertainty $\\pm 0.01$ [S1].\n\n` +
          `| Case | Value |\n| --- | ---: |\n| A | ${assistantIndex} |\n| B | ${assistantIndex + 1} |\n\n` +
          'A long paragraph keeps the history measurable while content-visibility skips offscreen rows during drag reflow. '.repeat(1),
        createdAt: createdAt + index * 1000,
      });
    }
  }

  return {
    id: 'reader-resize-perf-session',
    scopeType: 'paper',
    workspaceId,
    title: 'Reader resize performance fixture',
    ragScopeMode: 'current',
    ragScopePaperIds: [],
    createdAt,
    updatedAt: createdAt + MESSAGE_COUNT * 1000,
    messages,
  };
}

async function readPerformanceMetrics(app) {
  const result = await app.cdp.send('Performance.getMetrics');
  return Object.fromEntries(result.metrics.map((metric) => [metric.name, metric.value]));
}

function metricDelta(before, after, key) {
  return (Number(after[key]) || 0) - (Number(before[key]) || 0);
}

function widthStorageCount(writes, storageKey) {
  return writes.filter((key) => key === storageKey).length;
}

async function newestMtimeMs(rootDir) {
  let newest = 0;
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, await newestMtimeMs(entryPath));
    } else if (entry.isFile()) {
      newest = Math.max(newest, (await fs.stat(entryPath)).mtimeMs);
    }
  }
  return newest;
}

async function assertPerfBuildIsCurrent(projectRoot) {
  const distIndex = await fs.stat(path.join(projectRoot, 'dist', 'index.html'));
  const appInputs = [
    path.join(projectRoot, 'index.html'),
    path.join(projectRoot, 'vite.config.ts'),
    path.join(projectRoot, 'package.json'),
  ];
  let newestInput = await newestMtimeMs(path.join(projectRoot, 'src'));
  for (const input of appInputs) {
    newestInput = Math.max(newestInput, (await fs.stat(input)).mtimeMs);
  }
  assert.ok(
    distIndex.mtimeMs + 1000 >= newestInput,
    'dist/ is older than application source; run `npx vite build` before the performance benchmark',
  );
}

test('reader three-column drag: coalesced preview, zero content churn, bounded layout and frame budget', {
  skip: !ENABLED && 'set PAPERQUAY_PERF=1 to run the isolated Electron drag benchmark',
  timeout: 180_000,
}, async () => {
  await assertPerfBuildIsCurrent(process.cwd());
  await fs.mkdir(path.resolve('.tmp-work'), { recursive: true });
  const tempRoot = await fs.mkdtemp(path.resolve('.tmp-work', 'reader-resize-perf-'));
  const userDataDir = path.join(tempRoot, 'profile');
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const pdfPath = path.join(dataDir, 'perf-fixtures', 'reader-resize-30-pages.pdf');
  const mineruCacheRoot = path.join(dataDir, '.mineru-cache');
  let app;

  try {
    await fs.mkdir(path.dirname(pdfPath), { recursive: true });
    await createFixturePdf(pdfPath);
    app = await launchPaperQuay({
      userDataDir,
      port: 9560,
      extraArgs: [
        '--no-sandbox',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion',
      ],
    });
    await app.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`);

    const imported = await app.evaluate(`window.paperquay.invoke('library_import_pdfs', {
      request: {
        paths: [${JSON.stringify(pdfPath)}],
        importMode: 'copy',
        metadata: {
          ${JSON.stringify(pdfPath)}: {
            title: 'Reader Resize Performance Fixture',
            author: 'PaperQuay Audit',
            year: '2026'
          }
        }
      }
    })`);
    const importedPaper = imported?.find((item) => item?.status === 'imported')?.paper;
    assert.ok(importedPaper?.id, `failed to import perf PDF: ${JSON.stringify(imported)}`);
    const workspaceId = `native-library:${importedPaper.id}`;
    const cachePaths = buildMineruCachePaths(mineruCacheRoot, {
      workspaceId,
      itemKey: importedPaper.id,
      localPdfPath: importedPaper.attachments?.[0]?.storedPath ?? pdfPath,
      title: importedPaper.title,
    });
    await fs.mkdir(cachePaths.directory, { recursive: true });
    await fs.writeFile(
      cachePaths.contentJsonPath,
      JSON.stringify(buildMineruFixture()),
      'utf8',
    );

    const session = buildQaSession(workspaceId);
    const savedSession = await app.evaluate(`window.paperquay.invoke('qa_sessions_upsert', {
      session: ${JSON.stringify(session)},
      pruneRemovedMessages: true,
    })`);
    assert.equal(savedSession?.id, session.id, 'QA fixture session was not saved');

    await app.evaluate(`(() => {
      localStorage.setItem(${JSON.stringify(ASSISTANT_STORAGE_KEY)}, ${JSON.stringify(String(ASSISTANT_PANEL_WIDTH))});
      localStorage.setItem(${JSON.stringify(PANE_RATIO_STORAGE_KEY)}, '0.5');
      return true;
    })()`);
    await app.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PERF_HOOK_SCRIPT });
    await app.cdp.send('Performance.enable');
    await app.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await app.reload();
    await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id]'))`, { timeoutMs: 60_000 });

    const opened = await app.evaluate(`(() => {
      const row = document.querySelector('[data-paper-row-id]');
      if (!row) return false;
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
      return true;
    })()`);
    assert.equal(opened, true, 'library fixture row was not openable');

    await app.waitFor(
      `Boolean(document.querySelector('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]'))`,
      { timeoutMs: 90_000, intervalMs: 100 },
    );
    await app.waitFor(
      `document.querySelectorAll('[data-block-id]').length >= 8 && document.querySelectorAll('.katex').length >= 4`,
      { timeoutMs: 90_000, intervalMs: 100 },
    );
    await app.waitFor(
      `document.querySelectorAll('iframe[title="HTML answer preview"]').length === ${HTML_IFRAMES}`,
      { timeoutMs: 90_000, intervalMs: 100 },
    );
    await app.waitFor(
      `Array.from(document.querySelectorAll('iframe[title="HTML answer preview"]')).every((frame) => frame.contentDocument?.readyState === 'complete')`,
      { timeoutMs: 30_000, intervalMs: 100 },
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const initialPdfIdle = await app.evaluate(`window.__pqWaitForPdfIdle(600)`);
    assert.equal(initialPdfIdle.quiet, true, `PDF rendering did not settle before measurement: ${JSON.stringify(initialPdfIdle)}`);

    const fixtureInfo = await app.evaluate(`(() => ({
      blocks: ${PAGE_COUNT * BLOCKS_PER_PAGE},
      mountedBlocks: document.querySelectorAll('[data-block-id]').length,
      katex: document.querySelectorAll('.katex').length,
      iframes: document.querySelectorAll('iframe[title="HTML answer preview"]').length,
      pdfPages: document.querySelectorAll('.page').length,
      libraryHidden: Boolean(document.querySelector('.pq-library-workspace')?.closest('[hidden]')),
      libraryRows: document.querySelectorAll('[data-paper-row-id]').length,
      readingSeparator: document.querySelector('[aria-label*="调整阅读分栏"]')?.getAttribute('aria-label') ?? null,
      assistantSeparator: document.querySelector('[aria-label*="调整问答侧栏宽度"]')?.getAttribute('aria-label') ?? null,
      paneRatio: localStorage.getItem(${JSON.stringify(PANE_RATIO_STORAGE_KEY)}),
      assistantWidth: localStorage.getItem(${JSON.stringify(ASSISTANT_STORAGE_KEY)}),
    }))()`);
    assert.equal(fixtureInfo.iframes, HTML_IFRAMES);
    assert.ok(fixtureInfo.readingSeparator, 'reading split separator is missing');
    assert.ok(fixtureInfo.assistantSeparator, 'assistant resize separator is missing');
    assert.ok(fixtureInfo.mountedBlocks >= 8, 'structured blocks did not mount');
    assert.ok(fixtureInfo.katex >= 4, 'KaTeX formulas did not mount');

    const idleBefore = await readPerformanceMetrics(app);
    await app.evaluate(`window.__pqPerfReset()`);
    const idleMeasurement = await app.evaluate(`window.__pqMeasureIdle(${DRAG_DURATION_MS})`);
    const idleAfter = await readPerformanceMetrics(app);
    const idleSnapshot = await app.evaluate(`window.__pqPerfSnapshot()`);
    const idle = {
      frames: frameStats(idleMeasurement.frames),
      taskMs: round(metricDelta(idleBefore, idleAfter, 'TaskDuration') * 1000),
      layoutCount: metricDelta(idleBefore, idleAfter, 'LayoutCount'),
    };
    console.log(
      `[reader-resize] idle: p50=${idle.frames.p50Ms}ms p95=${idle.frames.p95Ms}ms ` +
      `task=${idle.taskMs}ms layout=${idle.layoutCount} ` +
      `react=${idleSnapshot.reactCommits} pdfDraw=${idleSnapshot.pdfDrawCalls} ` +
      `blockMeasures=${idleSnapshot.blockMeasures} heatmap=${idleSnapshot.heatmapEvents.length} ` +
      `library=${idleSnapshot.libraryEvents.length}`,
    );
    const scenarios = [
      {
        name: 'reading',
        selector: '[aria-label*="调整阅读分栏"]',
        storageKey: PANE_RATIO_STORAGE_KEY,
        expectedResizeKind: 'reading',
      },
      {
        name: 'assistant',
        selector: '[aria-label*="调整问答侧栏宽度"]',
        storageKey: ASSISTANT_STORAGE_KEY,
        expectedResizeKind: 'assistant',
      },
    ];
    const report = { fixture: fixtureInfo, viewport: VIEWPORT, idle, scenarios: {} };

    for (const scenario of scenarios) {
      const rounds = [];
      for (let roundIndex = 0; roundIndex < ROUNDS; roundIndex += 1) {
        const direction = roundIndex % 2 === 0 ? 1 : -1;
        await new Promise((resolve) => setTimeout(resolve, 450));
        const settledPdf = await app.evaluate(`window.__pqWaitForPdfIdle(350)`);
        assert.equal(settledPdf.quiet, true, `${scenario.name}: PDF rendering did not settle before round ${roundIndex + 1}`);
        await app.evaluate(`window.__pqPerfReset()`);
        const beforeMetrics = await readPerformanceMetrics(app);
        const drag = await app.evaluate(`window.__pqMeasureDrag(${JSON.stringify({
          selector: scenario.selector,
          durationMs: DRAG_DURATION_MS,
          amplitude: DRAG_AMPLITUDE * direction,
        })})`);
        const afterMetrics = await readPerformanceMetrics(app);
        assert.equal(
          drag.beforeUp.resizeKind,
          scenario.expectedResizeKind,
          `${scenario.name}: root data-pane-resizing was not set`,
        );
        assert.equal(drag.beforeUp.bodyResizing, true, `${scenario.name}: body.pq-resizing was not set`);
        assert.equal(
          drag.beforeUp.pdfDrawCalls,
          0,
          `${scenario.name}: PDF canvas redraw occurred during drag: ${JSON.stringify(drag.beforeUp)}`,
        );
        assert.equal(drag.beforeUp.iframeLoads, 0, `${scenario.name}: HTML iframe reloaded during drag`);
        assert.equal(drag.beforeUp.blockMeasures, 0, `${scenario.name}: block height was measured during drag`);
        assert.equal(
          drag.beforeUp.reactCommits,
          0,
          `${scenario.name}: React committed during drag: ` +
            `heatmapEvents=${JSON.stringify(drag.beforeUp.heatmapEvents)} ` +
            `libraryEvents=${JSON.stringify(drag.beforeUp.libraryEvents)}`,
        );
        assert.equal(
          widthStorageCount(drag.beforeUp.storageWrites, scenario.storageKey),
          0,
          `${scenario.name}: pane width was persisted during drag`,
        );
        const expectedPaneDelta = scenario.name === 'reading'
          ? (direction > 0 ? -DRAG_AMPLITUDE : DRAG_AMPLITUDE)
          : (direction > 0 ? DRAG_AMPLITUDE : -DRAG_AMPLITUDE);
        if (scenario.name === 'reading') {
          assert.ok(
            Math.abs(drag.beforeUp.readingPaneWidth - drag.before.readingPaneWidth) < 1,
            `reading: panes must stay unclipped without layout width mutation during drag (${drag.before.readingPaneWidth} -> ${drag.beforeUp.readingPaneWidth})`,
          );
          assert.match(
            drag.beforeUp.readingGuideTransform,
            /translate3d\(\d+px,\s*0px,\s*0px\)/,
            `reading: GPU translate3d divider guide must track pointer during drag (got "${drag.beforeUp.readingGuideTransform}")`,
          );
          const guideXMatch = drag.beforeUp.readingGuideTransform.match(/translate3d\((\d+)px/);
          const guideX = guideXMatch ? Number(guideXMatch[1]) : 0;
          const previewGuideDelta = guideX - drag.before.readingPaneWidth;
          assert.ok(
            Math.sign(previewGuideDelta) === Math.sign(expectedPaneDelta) &&
              Math.abs(previewGuideDelta) >= 80,
            `reading: divider guide did not follow pointer: initialWidth=${drag.before.readingPaneWidth} guideX=${guideX}`,
          );
        } else {
          const previewPaneDelta = drag.beforeUp.assistantPaneWidth - drag.before.assistantPaneWidth;
          assert.ok(
            Math.sign(previewPaneDelta) === Math.sign(expectedPaneDelta) &&
              Math.abs(previewPaneDelta) >= 80,
            `${scenario.name}: live preview did not follow the pointer: ` +
              `${drag.before.readingPaneWidth}/${drag.before.assistantPaneWidth} -> ` +
              `${drag.beforeUp.readingPaneWidth}/${drag.beforeUp.assistantPaneWidth}`,
          );
        }
        assert.ok(
          Math.abs(drag.beforeUp.pageWidth - drag.before.pageWidth) < 1,
          `${scenario.name}: PDF page size updated during drag (${drag.before.pageWidth} -> ${drag.beforeUp.pageWidth})`,
        );
        if (scenario.name === 'assistant') {
          assert.ok(
            Math.abs(
              drag.beforeUp.assistantContentWidth - drag.before.assistantContentWidth,
            ) < 1,
            'assistant: chat content must stay at its frozen width during drag',
          );
          assert.match(
            drag.beforeUp.assistantFillTransform,
            /scaleX\((?!0\))/,
            'assistant: preview fill must follow the dragged width',
          );
        }

        const taskMs = round(metricDelta(beforeMetrics, afterMetrics, 'TaskDuration') * 1000);
        const scriptMs = round(metricDelta(beforeMetrics, afterMetrics, 'ScriptDuration') * 1000);
        const layoutMs = round(metricDelta(beforeMetrics, afterMetrics, 'LayoutDuration') * 1000);
        const styleMs = round(metricDelta(beforeMetrics, afterMetrics, 'RecalcStyleDuration') * 1000);
        const layoutCount = metricDelta(beforeMetrics, afterMetrics, 'LayoutCount');
        const styleCount = metricDelta(beforeMetrics, afterMetrics, 'RecalcStyleCount');
        const frames = frameStats(drag.frames);

        await new Promise((resolve) => setTimeout(resolve, 500));
        const afterSnapshot = await app.evaluate(`window.__pqPerfSnapshot()`);
        assert.equal(afterSnapshot.resizeKind, null, `${scenario.name}: resize root attribute was not cleared`);
        assert.equal(afterSnapshot.bodyResizing, false, `${scenario.name}: body resize class leaked`);
        if (scenario.name === 'assistant') {
          assert.equal(
            afterSnapshot.assistantFillTransform,
            'scaleX(0)',
            'assistant: preview fill was not reset after release',
          );
        }
        assert.equal(
          widthStorageCount(afterSnapshot.storageWrites, scenario.storageKey),
          1,
          `${scenario.name}: final pane width must be persisted exactly once`,
        );
        assert.ok(afterSnapshot.blockMeasures > 0, `${scenario.name}: blocks were not finalized after release`);
        assert.ok(afterSnapshot.pdfDrawCalls > 0, `${scenario.name}: PDF was not finalized after release`);
        assert.ok(
          afterSnapshot.blockMeasures >= afterSnapshot.mountedBlocks &&
            afterSnapshot.blockMeasures <= afterSnapshot.mountedBlocks * 2 + 8,
          `${scenario.name}: block finalize measured outside the single-pass budget: ` +
            `${afterSnapshot.blockMeasures}/${afterSnapshot.mountedBlocks}`,
        );
        assert.ok(
          afterSnapshot.pdfDrawCalls < 15_000,
          `${scenario.name}: PDF redraw exceeded the single-fit budget: ${afterSnapshot.pdfDrawCalls}`,
        );
        assert.equal(afterSnapshot.iframeLoads, 0, `${scenario.name}: iframe reloaded during finalize`);
        assert.ok(afterSnapshot.reactCommits > 0, `${scenario.name}: committed layout state did not render`);
        if (scenario.name === 'reading') {
          const expectedDelta = direction > 0 ? -DRAG_AMPLITUDE : DRAG_AMPLITUDE;
          const actualDelta = afterSnapshot.readingPaneWidth - drag.before.readingPaneWidth;
          assert.ok(
            Math.sign(actualDelta) === Math.sign(expectedDelta) && Math.abs(actualDelta) >= 80,
            `reading pane did not commit the dragged width (direction ${direction}): ` +
              `${drag.before.readingPaneWidth} -> ${afterSnapshot.readingPaneWidth}`,
          );
        } else {
          const expectedDelta = direction > 0 ? DRAG_AMPLITUDE : -DRAG_AMPLITUDE;
          const actualDelta = afterSnapshot.assistantPaneWidth - drag.before.assistantPaneWidth;
          assert.ok(
            Math.sign(actualDelta) === Math.sign(expectedDelta) && Math.abs(actualDelta) >= 80,
            `assistant pane did not commit the dragged width (direction ${direction}): ` +
              `${drag.before.assistantPaneWidth} -> ${afterSnapshot.assistantPaneWidth}`,
          );
        }
        assert.ok(
          Math.abs(afterSnapshot.pageWidth - drag.before.pageWidth) > 4,
          `${scenario.name}: PDF page did not fit the final pane width (${drag.before.pageWidth} -> ${afterSnapshot.pageWidth})`,
        );

        const result = {
          round: roundIndex + 1,
          frames,
          taskMs,
          scriptMs,
          layoutMs,
          styleMs,
          layoutCount,
          styleCount,
          before: drag.before,
          beforeUp: drag.beforeUp,
          afterRelease: afterSnapshot,
        };
        rounds.push(result);
        console.log(
          `[reader-resize] ${scenario.name} round ${roundIndex + 1}: ` +
          `p50=${frames.p50Ms}ms p95=${frames.p95Ms}ms max=${frames.maxMs}ms ` +
          `task=${taskMs}ms script=${scriptMs}ms layout=${layoutMs}ms/${layoutCount} style=${styleMs}ms/${styleCount} ` +
          `pdfDraw=${afterSnapshot.pdfDrawCalls} blockMeasures=${afterSnapshot.blockMeasures}`,
        );
      }

      const summary = {
        p50Ms: round(median(rounds.map((item) => item.frames.p50Ms)), 2),
        p95Ms: round(median(rounds.map((item) => item.frames.p95Ms)), 2),
        maxMs: round(median(rounds.map((item) => item.frames.maxMs)), 2),
        over25ms: Math.round(median(rounds.map((item) => item.frames.over25ms))),
        over50ms: Math.round(median(rounds.map((item) => item.frames.over50ms))),
        taskMs: round(median(rounds.map((item) => item.taskMs))),
        scriptMs: round(median(rounds.map((item) => item.scriptMs))),
        layoutMs: round(median(rounds.map((item) => item.layoutMs))),
        styleMs: round(median(rounds.map((item) => item.styleMs))),
        layoutCount: Math.round(median(rounds.map((item) => item.layoutCount))),
        styleCount: Math.round(median(rounds.map((item) => item.styleCount))),
      };
      report.scenarios[scenario.name] = { summary, rounds };
      console.log(
        `[reader-resize] ${scenario.name} median: p95=${summary.p95Ms}ms task=${summary.taskMs}ms ` +
        `layout=${summary.layoutMs}ms/${summary.layoutCount} style=${summary.styleMs}ms/${summary.styleCount}`,
      );

      assert.ok(summary.p95Ms <= 25, `${scenario.name}: frame P95 ${summary.p95Ms}ms exceeds 25ms`);
      assert.equal(summary.over50ms, 0, `${scenario.name}: drag produced a >50ms frame`);
      assert.ok(summary.taskMs <= 490, `${scenario.name}: main-thread Task ${summary.taskMs}ms exceeds 35% of drag`);
      if (scenario.name === 'assistant') {
        assert.ok(
          summary.layoutCount <= 180,
          `assistant: LayoutCount ${summary.layoutCount} exceeds the visible-content budget (baseline 722)`,
        );
      }
    }

    console.log(`[reader-resize] report: ${JSON.stringify({ idle, scenarios: Object.fromEntries(
      Object.entries(report.scenarios).map(([name, value]) => [name, value.summary]),
    ) })}`);
    assert.equal(app.exceptions.length, 0, `renderer exceptions: ${app.exceptions.join('\n')}`);
  } finally {
    await app?.stop().catch(() => {});
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});
