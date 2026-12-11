import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = process.cwd();
const output = path.resolve(root, '.tmp-test/qa-research-layout');
await mkdir(output, { recursive: true });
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
    for (const width of [360, 408, 540]) for (const floating of [false, true]) for (const scenario of ['default', 'slash', 'status', 'overflow']) {
      const win = new BrowserWindow({ width: width + (floating ? 24 : 0), height: 860, useContentSize: true, show: false, frame: false,
        webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
      await win.loadFile(path.join(output, 'index.html'), { query: { width: String(width), floating: String(floating), scenario } });
      await win.webContents.executeJavaScript(\`new Promise(resolve => {
        const check = () => document.documentElement.dataset.qaFixtureReady ? requestAnimationFrame(() => requestAnimationFrame(resolve)) : setTimeout(check, 20);
        check();
      })\`);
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
        return { width:pr.width, composerWidth:cr.width, documentOverflow:document.documentElement.scrollWidth > innerWidth,
          outside, researchWrap: research ? getComputedStyle(research).flexWrap : null,
          statusVisible:!!research, slashOptions:document.querySelectorAll('[role="option"]').length,
          menus, viewportWidth:innerWidth, viewportHeight:innerHeight };
      })()\`);
      const name = [floating ? 'floating' : 'docked', width, scenario].join('-');
      fs.writeFileSync(path.join(output, name+'.png'), (await win.webContents.capturePage()).toPNG());
      const pass = !metrics.documentOverflow && !metrics.outside.length && (!metrics.statusVisible || metrics.researchWrap === 'wrap') &&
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
const electron = spawn(require('electron'), [path.join(output, 'runner.cjs')], {
  cwd: root, env: electronEnv, windowsHide: true, stdio: 'pipe',
});
let diagnostics = '';
electron.stderr.on('data', (data) => { diagnostics += data; });
electron.stdout.on('data', (data) => { diagnostics += data; });
const code = await new Promise((resolve) => electron.on('exit', resolve));
await writeFile(path.join(output, 'electron.log'), diagnostics);
const report = JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8'));
console.log(`${report.filter((item) => item.pass && !item.errors.length).length}/${report.length} layout cases passed: ${output}`);
if (code !== 0) {
  console.error(diagnostics);
  console.error(JSON.stringify(report.filter((item) => !item.pass || item.errors.length), null, 2));
  process.exitCode = 1;
}
