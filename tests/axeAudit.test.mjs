import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  launchPaperQuay,
  makeUserDataDir,
} from './support/electronCdp.mjs';
import { writePdfFixtures } from './support/pdfFixtures.mjs';

const ENABLED = process.env.PAPERQUAY_AXE === '1';
const ASSET_DIR = process.env.PAPERQUAY_AXE_OUT_DIR
  ? path.resolve(process.env.PAPERQUAY_AXE_OUT_DIR)
  : process.env.PAPERQUAY_AUDIT_ROOT
    ? path.join(path.resolve(process.env.PAPERQUAY_AUDIT_ROOT), 'axe-assets')
    : process.env.PAPERQUAY_UPDATE_AUDIT_BASELINE === '1'
      ? path.resolve('docs/assets/audit-2026-11-24')
      : path.resolve('.tmp-audit', 'axe-assets');
const REPORT_PATH = path.join(ASSET_DIR, 'axe-report.json');
const SETTLE_MS = 750;

/**
 * E4/E1/B5：真实 Electron 渲染下的 axe 扫描与浅/深主题、中/英双语、窄屏与高缩放截图。
 *
 * 默认跳过（启动 Electron + 矩阵扫描约 1-2 分钟），发布前用
 *   PAPERQUAY_AXE=1 node --test tests/axeAudit.test.mjs
 * 运行；默认结果写入 .tmp-audit/axe-assets/（传 PAPERQUAY_AXE_OUT_DIR 或
 * PAPERQUAY_AUDIT_ROOT 可自定义输出目录；显式传 PAPERQUAY_UPDATE_AUDIT_BASELINE=1
 * 才更新 docs/assets/audit-2026-11-24/ 基线）。
 */

async function resolveElectronVersion() {
  const installedPkgPath = path.resolve('node_modules/electron/package.json');
  try {
    const installed = JSON.parse(await fs.readFile(installedPkgPath, 'utf8'));
    if (typeof installed?.version === 'string' && installed.version.trim()) {
      return installed.version.trim();
    }
  } catch {
    // 回退到 package.json 的 devDependencies.electron
  }
  try {
    const rootPkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
    const raw = rootPkg?.devDependencies?.electron;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim().replace(/^[~^]/, '');
    }
  } catch {
    // ignore
  }
  return 'unknown';
}

async function clickAria(app, labels) {
  const candidates = Array.isArray(labels) ? labels : [labels];
  const clicked = await app.evaluate(`(() => {
    const wanted = ${JSON.stringify(candidates)};
    const el = [...document.querySelectorAll('button,[role="button"]')]
      .find((node) => wanted.includes(node.getAttribute('aria-label')));
    if (!el) return false;
    el.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing control with aria-label ${candidates.join(' / ')}`);
}

async function toggleCommandPalette(app) {
  await app.evaluate(`(() => {
    const mac = window.paperquay.platform === 'darwin';
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true,
    }));
  })()`);
}

async function openLibrary(app) {
  await clickAria(app, ['文库', 'Library']);
  await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id]')) || document.body.innerText.includes('导入') || document.body.innerText.includes('Import')`);
  await app.waitFor(`document.body.innerText.includes('Audited Root Category')`, { timeoutMs: 30_000 });
}

async function selectPaperRow(app, paperId) {
  await closeAnyDialogOrMenu(app);
  await openLibrary(app);
  const selector = paperId ? `[data-paper-row-id=${JSON.stringify(paperId)}]` : '[data-paper-row-id]';
  const clicked = await app.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    if (!row) return false;
    row.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing paper row ${paperId ?? '(first)'}`);
  await app.evaluate(`document.querySelector('[data-library-open-details-drawer][aria-expanded="false"]')?.click()`);
  await app.waitFor(
    `Boolean(document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]'))`,
    { timeoutMs: 30_000 },
  );
}

async function closeAnyDialogOrMenu(app) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const hasOpen = await app.evaluate(`Boolean(document.querySelector('[role="dialog"], [role="menu"]'))`);
    if (!hasOpen) return;
    await app.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function openAttachmentMenu(app, paperId) {
  await selectPaperRow(app, paperId);
  const opened = await app.evaluate(`(() => {
    const section = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]');
    if (!section) return false;
    section.scrollIntoView({ block: 'center' });
    const trigger = section.querySelector('button[aria-haspopup="menu"]');
    if (!trigger) return false;
    trigger.click();
    return true;
  })()`);
  assert.equal(opened, true, 'failed to open attachment menu');
  await app.waitFor(`Boolean(document.querySelector('[role="menu"]'))`, { timeoutMs: 15_000 });
}

async function openAttachmentChangeDialog(app, paperId) {
  await openAttachmentMenu(app, paperId);
  const clicked = await app.evaluate(`(() => {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return false;
    const item = menu.querySelector('[role="menuitem"]:not([disabled])');
    if (!item) return false;
    item.click();
    return true;
  })()`);
  assert.equal(clicked, true, 'failed to select attachment action from menu');
  await app.waitFor(`Boolean(document.querySelector('#attachment-action'))`, { timeoutMs: 15_000 });
}

async function openAttachmentTool(app, paperId, labels) {
  await selectPaperRow(app, paperId);
  const clicked = await app.evaluate(`(() => {
    const section = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]');
    const trigger = [...section.querySelectorAll('button')].find(node => ['工具', 'Tools'].includes(node.textContent.trim()));
    trigger?.click();
    return Boolean(trigger);
  })()`);
  assert.equal(clicked, true, 'missing attachment tools');
  await app.waitFor(`Boolean(document.querySelector('[role="menu"]'))`);
  const selected = await app.evaluate(`(() => {
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(node => ${JSON.stringify(labels)}.includes(node.textContent.trim()));
    item?.click();
    return Boolean(item);
  })()`);
  assert.ok(selected, `missing attachment tool ${labels.join(' / ')}`);
}

async function openPdfLocatorPanel(app, paperId) {
  await openAttachmentTool(app, paperId, ['复核摘录定位', 'Review excerpt locations']);
  await app.waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, { timeoutMs: 15_000 });
}

async function openPdfQualityPanel(app, paperId) {
  await openAttachmentTool(app, paperId, ['检查与补齐 PDF…', 'Check and complete PDF…']);
  const ready = await app.evaluate(`(() => {
    const section = document.querySelector('section[aria-label="PDF 检查与补齐"], section[aria-label="PDF quality"]');
    if (!section) return false;
    section.scrollIntoView({ block: 'center' });
    const checkBtn = [...section.querySelectorAll('button')].find((node) => {
      const text = (node.textContent || '').trim();
      return text === '检查 PDF 与题录' || text === 'Check PDF against metadata';
    });
    if (checkBtn && !checkBtn.disabled) checkBtn.click();
    return true;
  })()`);
  assert.equal(ready, true, 'missing PdfQualityPanel section');
  await app.waitFor(
    `Boolean(document.querySelector('section[aria-label="PDF 检查与补齐"] article, section[aria-label="PDF quality"] article, section[aria-label="PDF 检查与补齐"] [role="status"], section[aria-label="PDF quality"] [role="status"]'))`,
    { timeoutMs: 30_000 },
  );
}

async function openReader(app) {
  await openLibrary(app);
  await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id]'))`, { timeoutMs: 30_000 });
  const opened = await app.evaluate(`(() => {
    const row = document.querySelector('[data-paper-row-id]');
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
    return true;
  })()`);
  assert.equal(opened, true, 'no imported paper row to open');
  await app.waitFor(`Boolean(document.querySelector('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]'))`, {
    timeoutMs: 60_000,
  });
}

async function openNotes(app, seededNoteTitle) {
  await clickAria(app, ['笔记', 'Notes']);
  await app.waitFor(`Boolean(document.querySelector('[aria-label="新建笔记"], [aria-label="New note"]'))`, { timeoutMs: 30_000 });
  if (seededNoteTitle) {
    await app.waitFor(
      `document.body.innerText.includes(${JSON.stringify(seededNoteTitle)}) || Boolean(document.querySelector('button[aria-label="展开未分类"]:not([disabled])'))`,
      { timeoutMs: 30_000 },
    );
    await app.evaluate(`(() => {
      if (document.body.innerText.includes(${JSON.stringify(seededNoteTitle)})) return true;
      const expandBtn = document.querySelector('button[aria-label="展开未分类"]:not([disabled])');
      if (expandBtn) expandBtn.click();
      return Boolean(expandBtn);
    })()`);
    await app.waitFor(`document.body.innerText.includes(${JSON.stringify(seededNoteTitle)})`, { timeoutMs: 30_000 });
    const clicked = await app.evaluate(`(() => {
      const target = [...document.querySelectorAll('button,[role="button"]')]
        .find((node) => (node.textContent || '').includes(${JSON.stringify(seededNoteTitle)}));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true, `missing seeded note ${seededNoteTitle}`);
  } else {
    await clickAria(app, ['新建笔记', 'New note']);
  }
  await app.waitFor(`Boolean(document.querySelector('.ProseMirror,[contenteditable="true"]'))`, { timeoutMs: 30_000 });
  if (seededNoteTitle) {
    await app.waitFor(`document.querySelectorAll('.ProseMirror mark').length >= 6`, { timeoutMs: 30_000 });
  }
}

async function openGraph(app) {
  await clickAria(app, ['知识图谱', 'Knowledge Graph']);
  await app.waitFor(`Boolean(document.querySelector('[aria-label="放大"], [aria-label="Zoom in"]'))`, { timeoutMs: 30_000 });
}

async function openSettings(app) {
  await clickAria(app, ['设置', 'Settings']);
  await app.waitFor(`Boolean(document.querySelector('#pq-preferences-title'))`, { timeoutMs: 30_000 });
}

async function openSettingsSection(app, label, readyText) {
  const clicked = await app.evaluate(`(() => {
    const nav = document.querySelector('nav[aria-label="设置分区"]') ?? document;
    const buttons = [...nav.querySelectorAll('button')];
    const exact = buttons.find((node) => (node.textContent || '').trim() === ${JSON.stringify(label)});
    const fallback = buttons.find((node) => (node.textContent || '').includes(${JSON.stringify(label)}));
    const el = exact ?? fallback;
    if (!el) return false;
    el.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing settings nav item ${label}`);
  await app.waitFor(
    `document.body.innerText.includes(${JSON.stringify(readyText)})`,
    { timeoutMs: 30_000 },
  );
}

async function openModelsSettingsWithParams(app) {
  await openSettingsSection(app, 'AI 模型', '模型预设');
  await app.evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]') ?? document;
    const paramsBtn = [...dialog.querySelectorAll('button')]
      .find((node) => (node.textContent || '').trim() === '参数' && node.getAttribute('aria-expanded') === 'false');
    if (paramsBtn) paramsBtn.click();
    return Boolean(paramsBtn);
  })()`);
}

async function setUiLanguage(app, language) {
  await app.evaluate(`(async () => {
    try {
      await window.paperquay.invoke('app_settings_patch', { patch: { uiLanguage: ${JSON.stringify(language)} } });
    } catch {}
    try {
      const raw = localStorage.getItem('paper-reader-settings-v3');
      const parsed = raw ? JSON.parse(raw) : {};
      parsed.uiLanguage = ${JSON.stringify(language)};
      localStorage.setItem('paper-reader-settings-v3', JSON.stringify(parsed));
    } catch {}
    return true;
  })()`);
  await app.reload();
  await app.waitFor(`document.documentElement.lang === ${JSON.stringify(language)}`, { timeoutMs: 30_000 });
  await app.injectAxe();
}

async function setDeviceMetrics(app, { width, height, deviceScaleFactor = 1 }) {
  await app.cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
}

async function clearDeviceMetrics(app) {
  await app.cdp.send('Emulation.clearDeviceMetricsOverride');
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function verifyDarkContrastInDom(app, theme) {
  const contrastReport = await app.evaluate(`(() => {
    const parseRgb = (cssColor) => {
      const m = String(cssColor || '').match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const composite = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1,
    });
    const lum = (c) => {
      const ch = (v) => {
        const n = v / 255;
        return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
    };
    const ratio = (a, b) => {
      const l1 = Math.max(lum(a), lum(b));
      const l2 = Math.min(lum(a), lum(b));
      return (l1 + 0.05) / (l2 + 0.05);
    };

    const hostSurface = ${JSON.stringify(theme)} === 'dark'
      ? { r: 26, g: 26, b: 26, a: 1 }
      : { r: 255, g: 255, b: 255, a: 1 };
    const marks = [...document.querySelectorAll('.ProseMirror mark')];
    const markResults = marks.map((mark) => {
      const style = getComputedStyle(mark);
      const fg = parseRgb(style.color);
      const bg = parseRgb(style.backgroundColor);
      if (!fg || !bg) return { text: mark.textContent, ratio: 0 };
      const effectiveBg = bg.a < 1 ? composite(bg, hostSurface) : bg;
      const effectiveFg = fg.a < 1 ? composite(fg, effectiveBg) : fg;
      return {
        text: mark.textContent,
        color: style.color,
        backgroundColor: style.backgroundColor,
        ratio: Number(ratio(effectiveFg, effectiveBg).toFixed(2)),
      };
    });
    return { markResults };
  })()`);

  assert.ok(contrastReport.markResults.length >= 6, `expected >=6 TipTap <mark> highlights in ${theme}/notes`);
  for (const item of contrastReport.markResults) {
    assert.ok(
      item.ratio >= 4.5,
      `${theme} TipTap <mark> "${item.text}" contrast must reach >=4.5:1, got ${item.ratio}:1 (${item.color} on ${item.backgroundColor})`,
    );
  }
}

async function verifyHtmlAnswerFrameContrast(app, theme) {
  const result = await app.evaluate(`(() => {
    const iframe = document.querySelector('iframe[title="HTML answer preview"]');
    if (!iframe) return { found: false };
    const doc = iframe.contentDocument;
    if (!doc || !doc.body) return { found: true, ready: false };
    const parseRgb = (cssColor) => {
      const m = String(cssColor || '').match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const composite = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1,
    });
    const lum = (c) => {
      const ch = (v) => {
        const n = v / 255;
        return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
    };
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    const hostSurface = ${JSON.stringify(theme)} === 'dark' ? { r: 26, g: 26, b: 26, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
    const win = doc.defaultView || window;
    const checks = ['p', 'h2', 'a', 'code', 'blockquote'].map((sel) => {
      const el = doc.querySelector(sel);
      if (!el) return null;
      const st = win.getComputedStyle(el);
      const fg = parseRgb(st.color);
      const rawBg = parseRgb(st.backgroundColor);
      const bg = rawBg && rawBg.a > 0 ? composite(rawBg, hostSurface) : hostSurface;
      const effectiveFg = fg ? composite(fg, bg) : null;
      return {
        selector: sel,
        color: st.color,
        backgroundColor: st.backgroundColor,
        ratio: effectiveFg ? Number(ratio(effectiveFg, bg).toFixed(2)) : 0,
      };
    }).filter(Boolean);
    return {
      found: true,
      ready: true,
      frameAttrTheme: iframe.getAttribute('data-pq-html-theme'),
      docAttrTheme: doc.documentElement.getAttribute('data-theme'),
      checks,
    };
  })()`);

  assert.equal(result.found, true, `expected HtmlAnswerFrame iframe in ${theme}/reader`);
  assert.equal(result.ready, true, `HtmlAnswerFrame contentDocument must be ready in ${theme}/reader`);
  assert.equal(result.frameAttrTheme, theme, `iframe data-pq-html-theme must match ${theme}`);
  assert.equal(result.docAttrTheme, theme, `iframe html[data-theme] must match ${theme}`);
  assert.ok(result.checks.length >= 4, 'expected HtmlAnswerFrame elements to be checked');
  for (const item of result.checks) {
    assert.ok(
      item.ratio >= 4.5,
      `${theme} HtmlAnswerFrame <${item.selector}> contrast must reach >=4.5:1, got ${item.ratio}:1 (${item.color} on ${item.backgroundColor})`,
    );
  }
}

async function closeSettings(app) {
  await app.evaluate(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  })()`);
  await app.waitFor(`!document.querySelector('#pq-preferences-title')`, { timeoutMs: 15_000 });
}

function serious(violations) {
  return violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical');
}

/**
 * Library/Reader 会显示夹具的绝对路径。截图前把用户目录替换为占位符，
 * 审计资产因此不含个人路径；只改可见文本，不影响此前的 axe 扫描结果。
 */
async function redactPersonalPaths(app) {
  await app.evaluate(`(() => {
    const pattern = /[A-Za-z]:\\\\+[^\\s"'<>]+/g;
    const replacement = 'C:\\\\PaperQuayAudit';
    const replace = (text) => String(text ?? '').replace(pattern, replacement);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const next = replace(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
      node = walker.nextNode();
    }
    for (const field of document.querySelectorAll('textarea,input')) {
      const proto = field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter && typeof field.value === 'string') setter.call(field, replace(field.value));
    }
    for (const element of document.querySelectorAll('*')) {
      for (const attribute of ['title', 'aria-label', 'alt', 'placeholder']) {
        const value = element.getAttribute(attribute);
        if (!value) continue;
        const next = replace(value);
        if (next !== value) element.setAttribute(attribute, next);
      }
    }
    return true;
  })()`);
}

function sanitizeReportValue(value) {
  if (typeof value === 'string') {
    return value
      .split(process.cwd()).join('<repo>')
      .replace(/[A-Za-z]:\\+[^\s"'<>]*/g, '<path>')
      .replace(/C:\\Users\\[^\\\s"']+/gi, '<user>');
  }
  if (Array.isArray(value)) return value.map(sanitizeReportValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeReportValue(item)]),
    );
  }
  return value;
}

test('E4/E1/B5: axe scan across workspaces, attachment dialogs/panels, themes, locales, 960x720 and 1.5x DPI', { skip: !ENABLED && 'set PAPERQUAY_AXE=1 to run' }, async () => {
  await fs.mkdir(ASSET_DIR, { recursive: true });
  const userDataDir = await makeUserDataDir('pq-axe-');
  const fixtureDir = path.join(userDataDir, 'PaperQuay');
  const fixtures = await writePdfFixtures(fixtureDir);
  const simplePath = path.join(fixtureDir, 'Long_' + 'filename_'.repeat(10) + 'original.pdf');
  await fs.rename(fixtures.simplePath, simplePath);
  const { chinesePath } = fixtures;
  const app = await launchPaperQuay({
    userDataDir,
    port: 9444,
    appPath: path.resolve('tests/support/axeElectronMain.cjs'),
    // 传递 Windows 抗遮挡与沙箱参数，避免后台窗口暂停 rAF/PDF.js 渲染与截图超时。
    extraArgs: [
      '--no-sandbox',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });

  const electronVersion = await resolveElectronVersion();
  const report = { generatedAt: new Date().toISOString(), electron: electronVersion, views: {}, totals: {} };

  try {
    await app.waitFor(`document.readyState === 'complete' && Boolean(window.paperquay)`);
    const imported = await app.evaluate(`window.paperquay.invoke('library_import_pdfs', {
      request: { paths: [${JSON.stringify(simplePath)}], importMode: 'copy' },
    })`);
    assert.ok(Array.isArray(imported) && imported.some((item) => item.status === 'imported'), 'fixture import failed');
    const importedPaperId = imported.find((item) => item.status === 'imported')?.paper?.id ?? 'paper-axe-fixture';

    await app.evaluate(`window.paperquay.invoke('library_update_paper', { request: {
      paperId: ${JSON.stringify(importedPaperId)},
      title: 'Rotor noise during transition flight',
      titleZh: '倾转旋翼过渡飞行中的噪声变化',
      year: '2026', publication: 'Rotor Research', authors: ['Lin Chen', 'Alex Li'],
      abstractText: 'This fixture follows the changing noise level through three flight conditions. The comparison links each measurement to the same observation point and rotor speed.',
      doi: '10.1234/' + 'identifier_'.repeat(12) + 'fixture',
      aiSummary: 'Three operating conditions are compared at the same observation point.',
      citationKey: 'CitationKey' + 'withNoWordBreaks'.repeat(8),
    } })`);

    // Attach a second PDF (translation) via lifecycle preview+commit so PaperAttachments,
    // AttachmentChangeDialog, PdfLocatorPanel, and PdfQualityPanel are all rendered & active.
    const translationPreview = await app.evaluate(`window.paperquay.invoke('library_preview_attachment_change', {
      request: {
        paperId: ${JSON.stringify(importedPaperId)},
        action: 'attach-translation',
        sourcePath: ${JSON.stringify(chinesePath)},
        importMode: 'copy',
        language: 'zh-CN',
        variant: 'standard',
      },
    })`);
    assert.ok(translationPreview?.previewVersion, `expected translation previewVersion: ${JSON.stringify(translationPreview)}`);
    await app.evaluate(`window.paperquay.invoke('library_commit_attachment_change', {
      request: {
        paperId: ${JSON.stringify(importedPaperId)},
        action: 'attach-translation',
        sourcePath: ${JSON.stringify(chinesePath)},
        importMode: 'copy',
        language: 'zh-CN',
        variant: 'standard',
        expectedUpdatedAt: ${JSON.stringify(translationPreview.expectedUpdatedAt)},
        previewVersion: ${JSON.stringify(translationPreview.previewVersion)},
        requestId: 'axe-seed-translation-1',
      },
    })`);

    // Seed nested categories so LiteratureCategorySidebar renders real parent/child treeitems.
    const rootCategory = await app.evaluate(`window.paperquay.invoke('library_create_category', {
      request: { name: 'Audited Root Category' },
    })`);
    assert.ok(rootCategory?.id, 'failed to seed root category');
    const childCategory = await app.evaluate(`window.paperquay.invoke('library_create_category', {
      request: { name: 'Audited Child Category', parentId: ${JSON.stringify(rootCategory.id)} },
    })`);
    assert.ok(childCategory?.id, 'failed to seed child category');

    // Seed a tagged note with all 6 TipTap highlight marks plus an excerpt anchor for PdfLocatorPanel.
    const seededNoteTitle = 'Axe Contrast & Tag Audit Note';
    const seededNote = await app.evaluate(`window.paperquay.invoke('notes_create', {
      request: {
        paperId: ${JSON.stringify(importedPaperId)},
        type: 'standalone',
        title: ${JSON.stringify(seededNoteTitle)},
        tags: ['contrast', 'a11y'],
        contentJson: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Yellow ', marks: [{ type: 'highlight', attrs: { color: '#fef3c7' } }] },
                { type: 'text', text: 'Green ', marks: [{ type: 'highlight', attrs: { color: '#d1fae5' } }] },
                { type: 'text', text: 'Blue ', marks: [{ type: 'highlight', attrs: { color: '#dbeafe' } }] },
                { type: 'text', text: 'Pink ', marks: [{ type: 'highlight', attrs: { color: '#fce7f3' } }] },
                { type: 'text', text: 'Purple ', marks: [{ type: 'highlight', attrs: { color: '#e9d5ff' } }] },
                { type: 'text', text: 'Gray', marks: [{ type: 'highlight', attrs: { color: '#f3f4f6' } }] },
              ],
            },
            {
              type: 'noteAnchorBlock',
              attrs: {
                anchorId: 'axe-locator-anchor-1',
                paperId: ${JSON.stringify(importedPaperId)},
                label: 'Page 1 excerpt',
                excerpt: 'PaperQuay Audit Fixture 1',
                sourceLabel: 'Excerpt',
                pageIndex: 0,
              },
            },
          ],
        },
      },
    })`);
    assert.ok(seededNote?.id, 'failed to seed tagged highlight note');

    // Seed a global QA session with an HTML answer so HtmlAnswerFrame contrast is audited in both themes.
    const seededQaSessionId = 'qa-axe-html-contrast-session';
    await app.evaluate(`window.paperquay.invoke('qa_sessions_upsert', {
      session: {
        id: ${JSON.stringify(seededQaSessionId)},
        title: 'HTML Contrast Audit',
        scopeType: 'global',
        workspaceId: null,
        createdAt: ${Date.now()},
        updatedAt: ${Date.now()},
        messages: [
          {
            id: 'msg-user-1',
            role: 'user',
            content: 'Summarize findings as HTML',
            createdAt: ${Date.now() - 1000},
          },
          {
            id: 'msg-assistant-1',
            role: 'assistant',
            renderMode: 'html',
            content: ${JSON.stringify('```html\n<section><h2>Dark Mode Contrast Audit</h2><p>Readable body text with <a href="https://example.org">reference link</a> and <code>inlineCode()</code>.</p><blockquote>Quoted key finding</blockquote></section>\n```')},
            createdAt: ${Date.now()},
          },
        ],
      },
    })`);

    const accessibilityFailures = [];
    const runScan = async (bucket, view, fileSuffix, open, afterScan) => {
      await open(app);
      // 等入场动画（如 pq-msg-in）结束（>=700ms），避免透明度过渡导致 color-contrast 误报。
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      if (bucket === 'narrow-960x720') {
        const viewport = await app.evaluate(`({
          width: innerWidth,
          height: innerHeight,
          contentWidth: document.documentElement.scrollWidth,
          contentHeight: document.documentElement.scrollHeight,
        })`);
        assert.equal(viewport.width, 960);
        assert.equal(viewport.height, 720);
        assert.ok(viewport.contentWidth <= viewport.width + 1, `${view} exceeds the narrow window horizontally`);
        assert.ok(viewport.contentHeight <= viewport.height + 1, `${view} exceeds the narrow window vertically`);
      }
      const result = await app.runAxe('body');
      report.views[bucket][view] = { ...result };
      console.log(`[axe] ${bucket}/${view}: ${result.violations.length} violations`);
      for (const violation of result.violations) {
        console.log(`  - ${violation.impact} ${violation.id} (${violation.nodes} nodes)`);
        for (const detail of violation.details ?? []) {
          console.log(`      ${detail.target}`);
          if (detail.summary) console.log(`      ${detail.summary.replace(/\n/g, ' | ').slice(0, 400)}`);
        }
      }
      for (const item of result.incomplete ?? []) {
        console.log(`  [incomplete] ${item.impact} ${item.id} (${item.nodes} nodes)`);
        for (const detail of item.details ?? []) {
          console.log(`      ${detail.target} :: ${(detail.html ?? '').slice(0, 160)}`);
        }
      }
      await redactPersonalPaths(app);
      const screenshot = path.join(ASSET_DIR, `${view}-${bucket}${fileSuffix}.png`);
      await app.screenshot(screenshot);
      report.views[bucket][view].screenshot = path.relative(process.cwd(), screenshot);

      if (afterScan) await afterScan(app);
      const blocking = serious(result.violations);
      if (blocking.length) accessibilityFailures.push({ bucket, view, blocking });
      const unexpectedIncomplete = (result.incomplete ?? [])
        .filter((item) => item.impact === 'serious' || item.impact === 'critical')
        .filter((item) => item.id !== 'color-contrast');
      if (unexpectedIncomplete.length) accessibilityFailures.push({ bucket, view, unexpectedIncomplete });
    };

    for (const theme of ['light', 'dark']) {
      await app.setTheme(theme);
      await app.injectAxe();
      report.views[theme] = {};

      await openLibrary(app);
      await toggleCommandPalette(app);
      await app.waitFor(`Boolean(document.querySelector('#pq-command-palette-title'))`);
      await app.waitFor(`document.activeElement?.getAttribute('role') === 'combobox'`);
      await toggleCommandPalette(app);
      await app.waitFor(`!document.querySelector('#pq-command-palette-title')`);
      await runScan(theme, 'library', '', openLibrary);
      await runScan(
        theme,
        'attachment-menu',
        '',
        (instance) => openAttachmentMenu(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
      await runScan(
        theme,
        'attachment-change-dialog',
        '',
        (instance) => openAttachmentChangeDialog(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
      await runScan(
        theme,
        'pdf-locator-panel',
        '',
        (instance) => openPdfLocatorPanel(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
      await runScan(
        theme,
        'pdf-quality-panel',
        '',
        (instance) => openPdfQualityPanel(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
      await runScan(
        theme,
        'notes',
        '',
        (instance) => openNotes(instance, seededNoteTitle),
        (instance) => verifyDarkContrastInDom(instance, theme),
      );
      await runScan(theme, 'graph', '', openGraph);
      await runScan(theme, 'settings', '', openSettings);
      await toggleCommandPalette(app);
      assert.equal(await app.evaluate(`Boolean(document.querySelector('#pq-preferences-title')) && !document.querySelector('#pq-command-palette-title')`), true);
      await runScan(theme, 'settings-library', '', (instance) => openSettingsSection(instance, '文库与 Zotero', '默认文献存储文件夹'));
      await runScan(theme, 'settings-reading', '', (instance) => openSettingsSection(instance, '阅读显示', '阅读正文字体'));
      await runScan(theme, 'settings-models', '', openModelsSettingsWithParams);
      await runScan(theme, 'settings-mineru', '', (instance) => openSettingsSection(instance, '文档解析', 'MinerU API Token'));
      await runScan(theme, 'settings-translation', '', (instance) => openSettingsSection(instance, '翻译', '全文与标题翻译引擎'));
      await runScan(theme, 'settings-summary-qa', '', (instance) => openSettingsSection(instance, '概览与问答', '侧边会话快捷模板'));
      await runScan(theme, 'settings-storage', '', (instance) => openSettingsSection(instance, '存储与目录权限', '存储总览与健康状态'));
      await runScan(theme, 'settings-backup', '', (instance) => openSettingsSection(instance, '备份与迁移', '加密备份包'));
      await runScan(theme, 'settings-mcp', '', (instance) => openSettingsSection(instance, 'MCP 服务', '复制配置'));
      await runScan(theme, 'settings-updates', '', (instance) => openSettingsSection(instance, '软件更新', '检查更新'));
      await closeSettings(app);
      await runScan(
        theme,
        'reader',
        '',
        async (instance) => {
          await openReader(instance);
          const hasFrame = await instance.evaluate(`Boolean(document.querySelector('iframe[title="HTML answer preview"]'))`);
          if (!hasFrame) {
            const hasHistoryBtn = await instance.evaluate(`Boolean(document.querySelector('button[aria-label="历史记录"]'))`);
            if (!hasHistoryBtn) {
              await instance.evaluate(`(() => {
                const chatTab = [...document.querySelectorAll('button')]
                  .find((node) => node.getAttribute('aria-label') === '问答' || node.getAttribute('title') === '问答');
                if (chatTab) chatTab.click();
                return Boolean(chatTab);
              })()`);
              await instance.waitFor(`Boolean(document.querySelector('button[aria-label="历史记录"]'))`, { timeoutMs: 15_000 });
            }
            await instance.evaluate(`(() => {
              const historyBtn = document.querySelector('button[aria-label="历史记录"]');
              if (historyBtn) historyBtn.click();
              return Boolean(historyBtn);
            })()`);
            await instance.waitFor(
              `[...document.querySelectorAll('button')].some((node) => (node.textContent || '').includes('跨文献全局'))`,
              { timeoutMs: 15_000 },
            );
            await instance.evaluate(`(() => {
              const globalTab = [...document.querySelectorAll('button')]
                .find((node) => (node.textContent || '').includes('跨文献全局'));
              if (globalTab) globalTab.click();
              return Boolean(globalTab);
            })()`);
            await instance.waitFor(
              `[...document.querySelectorAll('button,[role="button"]')].some((node) => (node.textContent || '').includes('HTML Contrast Audit'))`,
              { timeoutMs: 15_000 },
            );
            await instance.evaluate(`(() => {
              const item = [...document.querySelectorAll('button,[role="button"]')]
                .find((node) => (node.textContent || '').includes('HTML Contrast Audit'));
              if (item) item.click();
              return Boolean(item);
            })()`);
            await instance.waitFor(
              `Boolean(document.querySelector('iframe[title="HTML answer preview"]')?.contentDocument?.querySelector('blockquote'))`,
              { timeoutMs: 20_000 },
            );
          }
        },
        async (instance) => {
          await verifyHtmlAnswerFrameContrast(instance, theme);
        },
      );
    }

    // Matrix 1: en-US locale check (light theme, attachment dialog + panels)
    await app.setTheme('light');
    await setUiLanguage(app, 'en-US');
    report.views['en-US'] = {};
    await runScan(
      'en-US',
      'library-attachments',
      '',
      (instance) => selectPaperRow(instance, importedPaperId),
    );
    await runScan(
      'en-US',
      'attachment-change-dialog',
      '',
      (instance) => openAttachmentChangeDialog(instance, importedPaperId),
      (instance) => closeAnyDialogOrMenu(instance),
    );
    await runScan(
      'en-US',
      'pdf-locator-panel',
      '',
      (instance) => openPdfLocatorPanel(instance, importedPaperId),
      (instance) => closeAnyDialogOrMenu(instance),
    );
    await setUiLanguage(app, 'zh-CN');

    // Exercise persisted inspector widths on a split layout, including the long identifiers above.
    await setDeviceMetrics(app, { width: 1500, height: 850 });
    for (const language of ['zh-CN', 'en-US']) {
      for (const width of [320, 350, 380, 420]) {
        await app.evaluate(`localStorage.setItem('paperquay-literature-details-width-v1', '${width}')`);
        await setUiLanguage(app, language);
        for (const theme of ['light', 'dark']) {
          await app.setTheme(theme);
          await selectPaperRow(app, importedPaperId);
          const dimensions = await app.evaluate(`(() => {
            const pane = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]').closest('aside');
            const scroll = pane.querySelector('[data-wheel-scroll-target]');
            const bounds = pane.getBoundingClientRect();
            const clippedButtons = [...pane.querySelectorAll('button,select,input')].filter(node => {
              const box = node.getBoundingClientRect();
              return box.width && box.height && (box.right > bounds.right + 1 || box.left < bounds.left - 1);
            }).map(node => node.getAttribute('aria-label') || node.textContent);
            return { width: pane.offsetWidth, content: scroll.scrollWidth, available: scroll.clientWidth, clippedButtons };
          })()`);
          assert.ok(Math.abs(dimensions.width - width) <= 1, JSON.stringify({ language, theme, width, dimensions }));
          assert.ok(dimensions.content <= dimensions.available + 1, JSON.stringify({ language, theme, width, dimensions }));
          assert.deepEqual(dimensions.clippedButtons, [], `controls outside ${width}px inspector, ${language}, ${theme}`);
          if (width === 320 || width === 420) {
            await app.evaluate(`document.querySelectorAll('button[aria-label="关闭通知"], button[aria-label="Dismiss notification"]').forEach(button => button.click())`);
            await app.screenshot(path.join(ASSET_DIR, `inspector-${width}-${language}-${theme}.png`));
          }
        }
      }
    }
    await setUiLanguage(app, 'zh-CN');
    await clearDeviceMetrics(app);

    // Matrix 2: Narrow 960x720 viewport via CDP Emulation.setDeviceMetricsOverride
    report.views['narrow-960x720'] = {};
    await setDeviceMetrics(app, { width: 960, height: 720, deviceScaleFactor: 1 });
    try {
      await runScan(
        'narrow-960x720',
        'library-attachments',
        '',
        (instance) => selectPaperRow(instance, importedPaperId),
      );
      await runScan(
        'narrow-960x720',
        'attachment-change-dialog',
        '',
        (instance) => openAttachmentChangeDialog(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
      await closeAnyDialogOrMenu(app);
      await runScan('narrow-960x720', 'reader-compare', '', async (instance) => {
        await openReader(instance);
        await clickAria(instance, ['PDF 对照', 'PDF Compare']);
        await instance.waitFor(`document.querySelectorAll('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]').length >= 2`);
        const panes = await instance.evaluate(`[...document.querySelectorAll('.paperquay-pdf-linked[data-pdf-phase="page-rendered"]')]
          .map(node => node.getBoundingClientRect())
          .filter(rect => rect.width && rect.height)
          .map(({ left, right, top, bottom }) => ({ left, right, top, bottom }))
          .sort((first, second) => first.left - second.left)`);
        assert.equal(panes.length, 2);
        assert.ok(panes[0].right <= panes[1].left + 1, 'the two PDF panes overlap');
        for (const pane of panes) {
          assert.ok(pane.right - pane.left >= 100 && pane.bottom - pane.top >= 100, 'PDF pane collapsed');
          assert.ok(pane.left >= -1 && pane.right <= 961 && pane.top >= -1 && pane.bottom <= 721,
            'PDF pane extends outside the narrow window');
        }
      });
      await runScan('narrow-960x720', 'notes', '', (instance) => openNotes(instance, seededNoteTitle));
      await runScan('narrow-960x720', 'graph', '', openGraph);
    } finally {
      await clearDeviceMetrics(app);
    }

    // Matrix 3: High-DPI 1.5x scale factor via CDP Emulation.setDeviceMetricsOverride
    report.views['scale-1.5x'] = {};
    await setDeviceMetrics(app, { width: 1280, height: 800, deviceScaleFactor: 1.5 });
    try {
      await runScan(
        'scale-1.5x',
        'library-attachments',
        '',
        (instance) => selectPaperRow(instance, importedPaperId),
      );
      await runScan(
        'scale-1.5x',
        'pdf-quality-panel',
        '',
        (instance) => openPdfQualityPanel(instance, importedPaperId),
        (instance) => closeAnyDialogOrMenu(instance),
      );
    } finally {
      await clearDeviceMetrics(app);
    }

    await closeAnyDialogOrMenu(app);
    const baseRatio = await app.evaluate('window.devicePixelRatio');
    for (const factor of [1.25, 1.5, 1]) {
      await app.evaluate(`document.title = 'audit-zoom-${factor}'`);
      await app.waitFor(`Math.abs(window.devicePixelRatio / ${baseRatio} - ${factor}) < 0.02`);
      await selectPaperRow(app, importedPaperId);
      const overflow = await app.evaluate(`(() => {
        const scroll = document.querySelector('section[aria-label="附件"], section[aria-label="Attachments"]').closest('aside').querySelector('[data-wheel-scroll-target]');
        return Math.max(document.documentElement.scrollWidth - innerWidth, scroll.scrollWidth - scroll.clientWidth);
      })()`);
      assert.ok(overflow <= 1, `inspector overflows by ${overflow}px at native zoom ${factor}`);
      await app.screenshot(path.join(ASSET_DIR, `page-zoom-${factor}.png`));
    }

    const all = Object.values(report.views).flatMap((views) => Object.values(views));
    report.totals = {
      views: all.length,
      violations: all.reduce((sum, view) => sum + view.violations.length, 0),
      seriousCritical: all.reduce((sum, view) => sum + serious(view.violations).length, 0),
      incomplete: all.reduce((sum, view) => sum + view.incomplete.length, 0),
      seriousCriticalIncomplete: all.reduce(
        (sum, view) => sum + (view.incomplete ?? []).filter(
          (item) => item.impact === 'serious' || item.impact === 'critical',
        ).length,
        0,
      ),
    };
    assert.deepEqual(accessibilityFailures, [], 'axe violations or unresolved accessibility checks');
    assert.equal(app.exceptions.length, 0, `renderer exceptions: ${app.exceptions.join('\n')}`);
  } finally {
    report.app = {
      stdoutTail: app.stdout.split('\n').slice(-40).join('\n'),
      stderrTail: app.stderr.split('\n').slice(-40).join('\n'),
      consoleTail: app.consoleLines.slice(-40),
      exceptions: app.exceptions,
    };
    await fs.writeFile(REPORT_PATH, `${JSON.stringify(sanitizeReportValue(report), null, 2)}\n`, 'utf8');
    await app.stop();
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
});
