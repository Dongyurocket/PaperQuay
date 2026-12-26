import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { electronBinary } from './support/electronCdp.mjs';

test.after(stopEsbuild);

// Run after npm run build to include production Tailwind and KaTeX styles.
test('MinerU reader reflows without colliding tags or losing the visible block', {
  skip: process.env.PAPERQUAY_READER_LAYOUT !== '1',
}, async () => {
  const scratch = path.resolve('.tmp-work');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, 'reader-layout-'));
  try {
    const styles = [...readFileSync('dist/index.html', 'utf8').matchAll(/href="([^"]+\.css)"/g)]
      .map(([, file]) => '<link rel="stylesheet" href="' + pathToFileURL(path.resolve('dist', file)) + '">');
    const bundle = await build({
      stdin: {
        contents: "import React from 'react'; import {createRoot} from 'react-dom/client';" +
          "import Viewer from './src/features/blocks/BlockViewer.tsx';" +
          "import {startPointerDrag} from './src/features/reader/usePointerDragResize.ts';" +
          'window.run = () => (' + exerciseReader.toString() + ')(React, createRoot, Viewer, startPointerDrag);',
        resolveDir: process.cwd(),
      },
      bundle: true, write: false, jsx: 'automatic', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [{
        name: 'isolated-reader',
        setup(builder) {
          builder.onLoad({ filter: /[\\/]pdfBlockCrop\.tsx?$/ }, () => ({
            contents: 'export const usePdfBlockCrop = () => ({dataUrl: "", loading: true});' +
              'export const DEFAULT_AI_CROP_QUALITY = 1, getPdfBlockCropDataUrl = async () => null, getPdfPageBlockCropDataUrls = async () => new Map();',
          }));
          builder.onLoad({ filter: /[\\/]blockReparse\.ts$/ }, () => ({
            contents: 'export const getAvailableReparseModelPresets = async () => [], reparseBlockWithAi = async () => null;',
          }));
        },
      }],
    });
    writeFileSync(path.join(dir, 'reader.js'), bundle.outputFiles[0].contents);
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; font-src \'self\' data:; style-src \'self\' \'unsafe-inline\'">' + styles.join('') +
      '<div id="root" style="height:960px"></div><script src="reader.js"></script>');
    writeFileSync(path.join(dir, 'main.cjs'), '(' + runElectron.toString() + ')()');
    const args = [
      ...(process.platform === 'win32' ? ['--no-sandbox', '--disable-gpu', '--disable-breakpad', '--disable-crash-reporter'] : []),
      '--user-data-dir=' + path.join(dir, 'profile'),
      path.join(dir, 'main.cjs'),
    ];
    const result = execFileSync(electronBinary(process.cwd()), args, {
      timeout: 45000, encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir },
    });
    console.log(result);
    assert.match(result, /reader layout passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function runElectron() {
  const { app, BrowserWindow } = require('electron');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1800, height: 1050, webPreferences: { backgroundThrottling: false, offscreen: true } });
    win.webContents.on('console-message', event => console.log(event.message));
    await win.loadFile(__dirname + '/index.html');
    console.log(await win.webContents.executeJavaScript('window.run().catch(e => e.stack)'));
    app.quit();
  }).catch((error) => {
    console.error(error);
    app.exit(1);
  });
}

async function exerciseReader(React, createRoot, Viewer, startPointerDrag) {
  const root = document.getElementById('root');
  const tree = createRoot(root);
  const errors = [];
  window.addEventListener('error', event => errors.push(event.message));
  const wait = async () => {
    for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
    await document.fonts.ready;
  };
  function check(condition, message) {
    if (!condition) throw new Error(message);
  }
  const formula = 'p=' + 'a_i+b_i+'.repeat(6) + 'c_i\\tag{2.1}';
  const text = 'Original https://example.org/' + 'x'.repeat(180) + ' $' + 'x+'.repeat(100) + 'y$ END';
  const samples = [
    ['paragraph', text],
    ['equation', formula],
    ['paragraph', '即 $V_n$ 和 $x_i$ (2.1)'],
    ['equation', 'x=y\\tag{2.2}'],
    ['paragraph', '$$\n' + formula + '\n$$'],
    ['equation', '\\begin{aligned}x&=1\\\\y&=2\\end{aligned}'],
    ['equation', '\\int_{-\\infty}^{\\infty}f(x)dx'],
  ];
  samples.push(
    ['equation', '\\frac{a'],
    ['equation', '\\begin{gathered}a=b\\\\c=d\\end{gathered}'],
    ['equation', '\\begin{array}{cc}a&b\\\\c&d\\end{array}'],
    ['equation', '\\begin{align}a&=b\\\\c&=d\\end{align}'],
  );
  const blocks = Array.from({ length: 180 }, (_, index) => {
    const [type, content] = samples[index] || ['paragraph', '长文换行与定位测试。'.repeat(35)];
    return { blockId: 'b' + index, pageIndex: 0, blockIndex: index, type, content, bbox: [0, 0, 100, 80] };
  });
  const props = {
    blocks, mineruPath: 'cloud:fixture', translations: { b0: text.replace('Original', '译文') },
    blockReparse: { edits: [], overrides: {}, hiddenBlockIds: new Set() },
    translationDisplayMode: 'original', translationLanguageLabel: '中文', onBlockClick() {}, pdfSource: { url: 'fixture' },
  };
  const render = async () => {
    tree.render(React.createElement(Viewer, props));
    await wait();
  };
  /** @param {string} selector @param {HTMLElement} [parent] */
  function element(selector, parent = document.body) {
    const node = parent.querySelector(selector);
    if (!(node instanceof HTMLElement)) throw new Error('Missing ' + selector);
    return node;
  }
  const block = (index) => element('[data-block-id="b' + index + '"]');
  const rect = (el) => el.getBoundingClientRect();
  await render();
  const pane = document.querySelector('[data-block-viewer-scroll]');
  const article = document.querySelector('[data-block-viewer-content]');
  async function resize(width) {
    root.style.width = root.offsetWidth + width - article.clientWidth + 'px';
    await wait();
    check(pane.scrollWidth === pane.clientWidth, 'page overflow at ' + width);
  }
  function checkFormula(index) {
    const html = block(index).querySelector('.katex-html');
    const tag = html.querySelector(':scope > .tag');
    const end = Math.max(...[...html.querySelectorAll(':scope > .base')].map(el => rect(el).right));
    const gap = rect(tag).left - end;
    check(Number.isFinite(gap) && gap >= 11, 'tag collision ' + index + ' gap=' + gap);
    return Math.round(gap);
  }
  for (const width of [480, 800, 1200, 1600, 570]) {
    await resize(width);
    const body = block(0).offsetWidth;
    const port = element('[data-pq-math]', block(1));
    console.log([article.clientWidth, body, block(1).offsetWidth, port.clientWidth - 28, checkFormula(1), checkFormula(4)].join(','));
    check(block(1).offsetWidth === width, 'equation width');
    if (width >= 1200) check(body === Math.min(1120, width * 0.85), 'body width');
    checkFormula(3);
    if (width === 570) {
      check(port.clientWidth - 28 === 500 && port.scrollWidth > port.clientWidth, '500px regression ' + [port.clientWidth, port.scrollWidth, getComputedStyle(port).paddingLeft]);
      port.focus();
      check(document.activeElement === port, 'formula keyboard focus');
      check(rect(port.querySelector('.base')).left >= rect(port).left, 'unreachable start');
      port.scrollLeft = port.scrollWidth;
      await wait();
      check(rect(port.querySelector('.tag')).right <= rect(port).right + 1 && !block(1).querySelector('.pq-equation-overflow-fade'), 'tag unreachable ' + [rect(port.querySelector('.tag')).right, rect(port).right, port.scrollLeft, !!block(1).querySelector('.pq-equation-overflow-fade')]);
      port.scrollLeft = 0;
    }
  }
  let copied;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { copied = value; } } });
  const copy = block(1).querySelector('[data-pq-math]').parentElement.querySelector('button');
  for (const altKey of [false, true]) {
    copy.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey }));
    check(copied === (altKey ? formula : '$$\n' + formula + '\n$$'), 'copy ' + copied);
  }
  check(block(2).textContent.includes('(2.1)') && block(5).querySelector('.mtable') && block(6).querySelector('.katex'), 'sample structure');
  check(block(7).querySelector('.katex-error') && block(7).textContent.includes('部分符号'), 'fallback');
  for (const index of [8, 9, 10]) {
    check(block(index).querySelector('.mtable') && !block(index).querySelector('.katex-error'), 'multi-line ' + index);
  }
  const range = document.createRange();
  range.setStartBefore(block(0).querySelector('.prose'));
  range.setEndAfter(block(2).querySelector('.prose'));
  document.getSelection().addRange(range);
  const clipboardData = new DataTransfer();
  article.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }));
  const selection = clipboardData.getData('text/plain');
  check(selection.includes('END') && selection.includes(formula) && selection.endsWith('(2.1)'), 'cross-block copy');
  document.getSelection().removeAllRanges();

  await resize(1200);
  element('[aria-label="原 PDF 切片"]', block(1)).click();
  await wait();
  check(block(1).offsetWidth === 960 && block(1).textContent.includes('原版 PDF 切片'), 'crop');
  element('[aria-label="显示排版"]', block(1)).click();
  await wait();
  check(block(1).offsetWidth === 1200, 'crop return');
  await resize(570);
  checkFormula(1);
  const shortMath = element('.katex', block(2));
  check(shortMath.offsetWidth === shortMath.clientWidth && shortMath.offsetHeight === shortMath.clientHeight,
    'short inline math has visible scrollbars');

  for (const mode of ['original', 'translated', 'bilingual']) {
    for (const font of ['sans', 'serif']) {
      props.translationDisplayMode = mode;
      props.readerFontFamily = font;
      await render();
      for (const clicks of [-3, 12, -9]) {
        const label = clicks > 0 ? '放大正文' : '缩小正文';
        const button = element('[aria-label="' + label + '"]');
        for (let i = 0; i < Math.abs(clicks); i++) button.click();
        await wait();
        const inline = element('.katex', block(0));
        check(inline.scrollWidth > inline.clientWidth && block(0).scrollWidth <= block(0).clientWidth, 'inline overflow');
        inline.focus();
        check(document.activeElement === inline, 'inline keyboard focus');
        const content = block(0).textContent;
        check(content.includes('Original') === (mode !== 'translated'), 'original mode');
        check(content.includes('译文') === (mode !== 'original'), 'translation mode');
        check(content.split('END').length === (mode === 'bilingual' ? 3 : 2), 'missing text');
        const scale = clicks === -3 ? 0.85 : clicks === 12 ? 1.45 : 1;
        check(parseFloat(getComputedStyle(block(0).querySelector('p')).fontSize) === 15 * scale, 'zoom');
        checkFormula(1);
        checkFormula(4);
      }
    }
  }
  pane.scrollTop = pane.scrollHeight / 2;
  await wait();
  function first() {
    return [...article.querySelectorAll('[data-block-id]')].find(el => rect(el).bottom > rect(pane).top);
  }
  const anchor = first().getAttribute('data-block-id');
  const tracked = first();
  const originalRect = tracked.getBoundingClientRect.bind(tracked);
  let reads = 0;
  tracked.getBoundingClientRect = () => {
    reads++;
    return originalRect();
  };
  const startWidth = root.offsetWidth;
  root.addEventListener('pointerdown', event => startPointerDrag(event, {
    onMove: move => { root.style.width = startWidth + move.clientX + 'px'; },
  }), { once: true });
  root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, buttons: 1 }));
  for (let step = 1; step <= 12; step++) {
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, buttons: 1, clientX: step * 15 }));
    await new Promise(requestAnimationFrame);
  }
  await wait();
  check(reads === 0, 'block measured during drag ' + reads);
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7 }));
  await wait();
  check(reads > 0 && reads < 4, 'unexpected block measurements after release ' + reads);
  tracked.getBoundingClientRect = originalRect;
  check(first()?.getAttribute('data-block-id') === anchor, 'anchor moved after drag');
  for (const width of [800, 1200, 1600, 480, 1200]) {
    await resize(width);
    check(first()?.getAttribute('data-block-id') === anchor, 'anchor moved from ' + anchor + ' to ' + first()?.getAttribute('data-block-id'));
  }
  for (const index of [150, 1, Number(anchor.slice(1))]) {
    props.activeBlockId = 'b' + index;
    await render();
    check(block(index) && rect(block(index)).top < rect(pane).bottom && rect(block(index)).bottom > rect(pane).top, 'jump ' + index);
  }
  const start = Number(anchor.slice(1));
  block(start).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  await wait();
  block(start + 2).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  await resize(800);
  check(article.querySelectorAll('[aria-checked="true"]').length === 3, 'multi-select after resize');
  check(!errors.length, errors.join('; '));
  return 'reader layout passed ' + anchor;
}
