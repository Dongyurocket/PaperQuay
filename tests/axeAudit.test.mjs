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

/**
 * E4/E1：真实 Electron 渲染下的 axe 扫描与浅/深主题截图。
 *
 * 默认跳过（启动 Electron + 双主题扫描约 1 分钟），发布前用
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

async function clickAria(app, label) {
  const clicked = await app.evaluate(`(() => {
    const el = [...document.querySelectorAll('button,[role="button"]')]
      .find((node) => node.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing control with aria-label ${label}`);
}

async function openLibrary(app) {
  await clickAria(app, '文库');
  await app.waitFor(`Boolean(document.querySelector('[data-paper-row-id]')) || document.body.innerText.includes('导入')`);
  await app.waitFor(`document.body.innerText.includes('Audited Root Category')`, { timeoutMs: 30_000 });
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
  await clickAria(app, '笔记');
  await app.waitFor(`Boolean(document.querySelector('[aria-label="新建笔记"]'))`, { timeoutMs: 30_000 });
  if (seededNoteTitle) {
    // Expand "未分类" tree node if it starts collapsed so seeded uncategorized notes appear in the tree.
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
    // 扫描列表 + 已打开的编辑器，而不是只扫空态。
    await clickAria(app, '新建笔记');
  }
  await app.waitFor(`Boolean(document.querySelector('.ProseMirror,[contenteditable="true"]'))`, { timeoutMs: 30_000 });
  if (seededNoteTitle) {
    await app.waitFor(`document.querySelectorAll('.ProseMirror mark').length >= 6`, { timeoutMs: 30_000 });
  }
}

async function openGraph(app) {
  await clickAria(app, '图谱');
  await app.waitFor(`Boolean(document.querySelector('[aria-label="放大"]'))`, { timeoutMs: 30_000 });
}

async function openSettings(app) {
  await clickAria(app, '设置');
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
    // 整个盘符绝对路径都替换掉：只去用户名仍会暴露仓库/夹具目录。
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
    // textarea/input 的值是属性而不是文本节点；MCP 配置片段里含 JSON 转义路径。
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
      // JSON 里的路径可能是双反斜杠转义；匹配一到多个反斜杠后的整段路径。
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

test('E4/E1: axe scan and light/dark screenshots of main workspaces', { skip: !ENABLED && 'set PAPERQUAY_AXE=1 to run' }, async () => {
  await fs.mkdir(ASSET_DIR, { recursive: true });
  const userDataDir = await makeUserDataDir('pq-axe-');
  const fixtureDir = path.join(userDataDir, 'PaperQuay');
  const { simplePath } = await writePdfFixtures(fixtureDir);
  const app = await launchPaperQuay({
    userDataDir,
    port: 9444,
    // 本机以管理员/远程会话运行时 Chromium OS 沙箱在 app ready 前崩溃
    // (0x80000003)；渲染器仍由 webPreferences.sandbox 限制 preload 的
    // Node 访问。同时禁用 Windows 窗口遮挡节流，避免后台窗体导致 rAF / PDF.js
    // 渲染与 Page.captureScreenshot 假死超时。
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

    // Seed nested categories so LiteratureCategorySidebar renders real parent/child treeitems.
    const rootCategory = await app.evaluate(`window.paperquay.invoke('library_create_category', {
      request: { name: 'Audited Root Category' },
    })`);
    assert.ok(rootCategory?.id, 'failed to seed root category');
    const childCategory = await app.evaluate(`window.paperquay.invoke('library_create_category', {
      request: { name: 'Audited Child Category', parentId: ${JSON.stringify(rootCategory.id)} },
    })`);
    assert.ok(childCategory?.id, 'failed to seed child category');

    // Seed a tagged note with all 6 TipTap highlight marks so axe verifies both
    // label-content-name-mismatch on the tag badge button and light/dark <mark> contrast.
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

    for (const theme of ['light', 'dark']) {
      await app.setTheme(theme);
      // setTheme 会 reload，window.axe 需要在每次导航后重新注入。
      await app.injectAxe();
      report.views[theme] = {};

      const scan = async (view, fileSuffix, open, afterScan) => {
        await open(app);
        // 等入场动画（如 pq-msg-in）结束：动画中间态的 opacity 会压低对比度，
        // axe 会把过渡帧误报为 serious color-contrast。
        await new Promise((resolve) => setTimeout(resolve, 700));
        const result = await app.runAxe('body');
        report.views[theme][view] = { ...result };
        console.log(`[axe] ${theme}/${view}: ${result.violations.length} violations`);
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
        if (afterScan) {
          await afterScan(app);
        }
        await redactPersonalPaths(app);
        const screenshot = path.join(ASSET_DIR, `${view}-${theme}${fileSuffix}.png`);
        await app.screenshot(screenshot);
        report.views[theme][view].screenshot = path.relative(process.cwd(), screenshot);

        const blocking = serious(result.violations);
        assert.deepEqual(blocking, [], `serious/critical axe violations in ${theme}/${view}`);
        // 未决的「可见文字与可访问名称不一致」同样按 serious 处理：修复前已复现两处。
        const unresolvedNames = (result.incomplete ?? [])
          .filter((item) => item.id === 'label-content-name-mismatch')
          .filter((item) => item.impact === 'serious' || item.impact === 'critical');
        assert.deepEqual(unresolvedNames, [], `unresolved label-content-name-mismatch in ${theme}/${view}`);

        // 允许的 serious incomplete 只有 axe 对 canvas/合成背景的 color-contrast 未决项；
        // 新增其它 serious/critical incomplete 必须在这里失败并复核。
        const unexpectedIncomplete = (result.incomplete ?? [])
          .filter((item) => item.impact === 'serious' || item.impact === 'critical')
          .filter((item) => item.id !== 'color-contrast');
        assert.deepEqual(unexpectedIncomplete, [], `unexpected serious/critical incomplete in ${theme}/${view}`);
      };

      await scan('library', '', openLibrary);
      await scan(
        'notes',
        '',
        (instance) => openNotes(instance, seededNoteTitle),
        (instance) => verifyDarkContrastInDom(instance, theme),
      );
      await scan('graph', '', openGraph);
      await scan('settings', '', openSettings);
      await scan('settings-library', '', (instance) => openSettingsSection(instance, '文库与 Zotero', '默认文献存储文件夹'));
      await scan('settings-reading', '', (instance) => openSettingsSection(instance, '阅读显示', '阅读正文字体'));
      await scan('settings-models', '', openModelsSettingsWithParams);
      await scan('settings-mineru', '', (instance) => openSettingsSection(instance, '文档解析', 'MinerU API Token'));
      await scan('settings-translation', '', (instance) => openSettingsSection(instance, '翻译', '全文与标题翻译引擎'));
      await scan('settings-summary-qa', '', (instance) => openSettingsSection(instance, '概览与问答', '侧边会话快捷模板'));
      await scan('settings-storage', '', (instance) => openSettingsSection(instance, '存储治理', '存储总览与健康状态'));
      await scan('settings-backup', '', (instance) => openSettingsSection(instance, '备份与迁移', '加密备份包'));
      await scan('settings-mcp', '', (instance) => openSettingsSection(instance, 'MCP 服务', '复制配置'));
      await scan('settings-updates', '', (instance) => openSettingsSection(instance, '软件更新', '检查更新'));
      await closeSettings(app);
      await scan(
        'reader',
        '',
        async (instance) => {
          await openReader(instance);
          // Ensure QA chat panel is open, then switch to our seeded HTML answer session.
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
