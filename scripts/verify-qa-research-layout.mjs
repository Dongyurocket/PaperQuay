import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = process.cwd();
const scratch = path.resolve(root, '.tmp-work', 'qa-research-layout');
await mkdir(scratch, { recursive: true });
const output = await mkdtemp(path.join(scratch, 'run-'));
const temp = path.join(output, 'temp');
Object.assign(process.env, {
  APPDATA: path.join(output, 'roaming'), LOCALAPPDATA: path.join(output, 'local'),
  TEMP: temp, TMP: temp, PYTHONNOUSERSITE: '1',
});
await Promise.all([temp, process.env.APPDATA, process.env.LOCALAPPDATA].map(dir => mkdir(dir, { recursive: true })));
await build({
  entryPoints: ['tests/support/qaResearchLayoutFixture.tsx'], outfile: path.join(output, 'fixture.js'),
  bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
});
const tailwind = spawn(process.execPath, [
  require.resolve('tailwindcss/lib/cli.js'), '-i', 'src/app/index.css', '-o', path.join(output, 'fixture.css'), '--minify',
], { cwd: root, windowsHide: true, stdio: 'pipe' });
let cssError = '';
tailwind.stderr.on('data', (data) => { cssError += data; });
if (await new Promise((resolve) => tailwind.on('exit', resolve)) !== 0) throw new Error(cssError);
await writeFile(path.join(output, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="fixture.css"></head><body style="margin:0"><div id="root"></div><script src="fixture.js"></script></body></html>');
async function checkPaperPicker() {
  const { document, innerWidth, innerHeight, KeyboardEvent } = globalThis;
  const paint = () => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
  const click = (selector, text) => {
    const target = [...document.querySelectorAll(selector)].find(el => !text || el.textContent.includes(text));
    if (!target) throw new Error(`Missing control: ${text || selector}`);
    target.click();
  };
  click('[aria-label="更多操作"]');
  await paint();
  click('summary', '科研模式');
  click('details[open] button', '/synthesize');
  await paint();
  click('[data-testid="qa-research-status"] button', '选择文献');
  await paint();
  const dialog = document.querySelector('[role="dialog"][aria-label="选择文献"]');
  if (!dialog || dialog.parentNode !== document.body || document.activeElement !== dialog.querySelector('input[type=text]')) {
    throw new Error('Paper picker did not open in the body with search focused');
  }
  const rect = dialog.getBoundingClientRect();
  if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) {
    throw new Error('Paper picker extends beyond the viewport');
  }
  click('[role=dialog] input[type=checkbox]');
  await paint();
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await paint();
  const run = [...document.querySelectorAll('[data-testid="qa-research-status"] button')].find(el => el.textContent === '直接运行');
  if (document.body.contains(dialog) || !document.activeElement?.textContent.includes('已选 1 篇') || !run || run.disabled) {
    throw new Error('Paper selection, Escape focus return, or synthesis quick-run failed');
  }
}

const runner = `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const output = ${JSON.stringify(output)};
app.setPath('userData', path.join(output, 'isolated-profile'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const report = [];
  try {
    for (const width of [320, 360, 408, 540]) for (const floating of [false, true]) for (const scenario of ['default', 'slash', 'status', 'overflow', 'research', 'empty', 'picker']) {
      const win = new BrowserWindow({ width: width + (floating ? 24 : 0), height: 860, useContentSize: true, show: false, frame: false,
        webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
      await win.loadFile(path.join(output, 'index.html'), { query: { width: String(width), floating: String(floating), scenario } });
      await win.webContents.executeJavaScript(\`new Promise(resolve => {
        const check = () => document.documentElement.dataset.qaFixtureReady ? requestAnimationFrame(() => requestAnimationFrame(resolve)) : setTimeout(check, 20);
        check();
      })\`);
      if (scenario === 'picker') {
        await win.webContents.executeJavaScript('(' + ${JSON.stringify(checkPaperPicker.toString())} + ')()');
      }
      if (scenario === 'research') {
        await win.webContents.executeJavaScript("document.querySelector('[aria-label=科研模式]').click()");
      }
      if (scenario === 'overflow') {
        await win.webContents.executeJavaScript(\`document.querySelector('[aria-label="更多操作"]').click(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => { const summary = Array.from(document.querySelectorAll('summary')).find(e => e.textContent.includes('科研模式')); summary.click(); resolve(); })))\`);
      }
      await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const metrics = await win.webContents.executeJavaScript(\`(() => {
        const composer = document.querySelector('.pq-chat-composer');
        const panel = document.querySelector('.pq-chat-workspace');
        const cr = composer.getBoundingClientRect(), pr = panel.getBoundingClientRect();
        const row = composer.querySelector('.flex-nowrap');
        const outside = Array.from(row.querySelectorAll('button, select')).filter(el => {
          const r=el.getBoundingClientRect(); return r.width && (r.left < cr.left - 1 || r.right > cr.right + 1);
        }).map(el=>el.getAttribute('aria-label') || el.textContent);
        const research = document.querySelector('[data-testid="qa-research-status"]');
        const menus = Array.from(composer.querySelectorAll('[role="listbox"], .z-50')).map(el=> {
          const r=el.getBoundingClientRect(); return { left:r.left, right:r.right, top:r.top, bottom:r.bottom };
        });
        const grid = document.querySelector('[data-testid=qa-empty-research-modes]');
        const singleColumn = new URLSearchParams(location.search).get('scenario') !== 'empty' || (grid?.children.length >= 6 &&
          Array.from(grid.children).every(el => Math.abs(el.getBoundingClientRect().left - grid.getBoundingClientRect().left) < 1));
        return { singleColumn, width:pr.width, composerWidth:cr.width, documentOverflow:document.documentElement.scrollWidth > innerWidth,
          outside, researchWrap: research ? getComputedStyle(research).flexWrap : null,
          statusVisible:!!research, slashOptions:document.querySelectorAll('[role="option"]').length,
          menus, viewportWidth:innerWidth, viewportHeight:innerHeight };
      })()\`);
      const name = [floating ? 'floating' : 'docked', width, scenario].join('-');
      fs.writeFileSync(path.join(output, name+'.png'), (await win.webContents.capturePage()).toPNG());
      const pass = metrics.singleColumn && !metrics.documentOverflow && !metrics.outside.length && (!metrics.statusVisible || metrics.researchWrap === 'wrap') &&
        metrics.menus.every(r=>r.left >= 0 && r.right <= metrics.viewportWidth + 1 && r.top >= 0 && r.bottom <= metrics.viewportHeight);
      report.push({ name, pass, metrics, errors });
      win.destroy();
    }
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    if (report.some(row=>!row.pass || row.errors.length)) process.exitCode = 1;
  } catch (error) { console.error(error); process.exitCode=1; }
  app.exit(process.exitCode || 0);
});
`;
// The runner is a test application with its own profile; it never starts PaperQuay's backend.
await writeFile(path.join(output, 'runner.cjs'), runner);
const electronEnv = { ...process.env };
delete electronEnv.ELECTRON_RUN_AS_NODE;
const electron = spawn(require('electron'), [`--user-data-dir=${path.join(output, 'isolated-profile')}`, path.join(output, 'runner.cjs')], {
  cwd: root, env: electronEnv, windowsHide: true, stdio: 'pipe',
});
let diagnostics = '';
electron.stderr.on('data', (data) => { diagnostics += data; });
electron.stdout.on('data', (data) => { diagnostics += data; });
const code = await new Promise((resolve) => electron.on('exit', resolve));
await writeFile(path.join(output, 'electron.log'), diagnostics);
const report = JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8').catch(error => {
  throw new Error(`Layout runner exited with ${code}: ${diagnostics}`, { cause: error });
}));
console.log(`${report.filter((item) => item.pass && !item.errors.length).length}/${report.length} layout cases passed: ${output}`);
if (code !== 0) {
  console.error(diagnostics);
  console.error(JSON.stringify(report.filter((item) => !item.pass || item.errors.length), null, 2));
  process.exitCode = 1;
}
