import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  NOTE_COLORS,
  NOTE_HIGHLIGHT_FALLBACK_INK,
  resolveNoteHighlightColors,
} from '../src/features/notes/noteUtils.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'HTMLIFrameElement',
  'Event',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'MutationObserver',
  'localStorage',
  'getComputedStyle',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
  configurable: true,
  get() {
    return this.parentElement ?? dom.window.document.body;
  },
});

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_ICONS = [
  'Activity',
  'AlertTriangle',
  'Archive',
  'Bold',
  'BookOpenText',
  'Check',
  'CheckCircle2',
  'ChevronDown',
  'ClipboardPaste',
  'Code2',
  'Copy',
  'Cpu',
  'Database',
  'Eye',
  'EyeOff',
  'FileText',
  'FolderOpen',
  'Heading1',
  'Heading2',
  'Heading3',
  'Highlighter',
  'Info',
  'Italic',
  'Languages',
  'Library',
  'List',
  'ListChecks',
  'ListOrdered',
  'Loader2',
  'MessageSquareText',
  'Pilcrow',
  'Plus',
  'Quote',
  'RefreshCw',
  'RemoveFormatting',
  'Save',
  'ScanText',
  'Scissors',
  'Settings2',
  'Strikethrough',
  'Tag',
  'TestTube2',
  'Trash2',
  'Wrench',
  'X',
];

async function loadVirtualBundle(contents: string, mocks: Record<string, string> = {}) {
  const bundle = await build({
    stdin: {
      contents,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'batch2-a11y-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            mocks[args.path]
              ? { path: args.path, namespace: 'batch2-a11y-fixture' }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'batch2-a11y-fixture' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

const dialogAndCommandsBundlePromise = loadVirtualBundle([
  "export { Dialog, DIALOG_OPEN_EVENT, hasOpenDialog } from './src/ui/dialog.tsx';",
  "export { dispatchGlobalShortcutEvent, registerCommands } from './src/ui/commands.ts';",
].join('\n'));

const htmlAnswerBundlePromise = loadVirtualBundle([
  "export { HtmlAnswerFrame, buildSandboxHtml, HTML_ANSWER_THEME_TOKENS } from './src/features/reader/chat/HtmlAnswerFrame.tsx';",
  "export { useThemeStore } from './src/stores/useThemeStore.ts';",
].join('\n'));

const noteToolbarBundlePromise = loadVirtualBundle([
  "export { NoteEditorHeader, localizeNoteText } from './src/features/notes/editor/toolbar.tsx';",
  "export { AppLocaleProvider } from './src/i18n/uiLanguage.tsx';",
].join('\n'));

const settingsBundlePromise = loadVirtualBundle(
  [
    "export { SettingsOptionGroup } from './src/app/settings/settingsPrimitives.tsx';",
    "export { McpSettingsSection } from './src/app/settings/McpSettingsSection.tsx';",
    "export { ReaderPreferencesModelsSection } from './src/features/reader/readerPreferencesModelsSection.tsx';",
    "export { ReaderPreferencesContent } from './src/features/reader/readerPreferencesContent.tsx';",
  ].join('\n'),
  {
    'lucide-react': LUCIDE_ICONS.map((icon) => `export const ${icon} = () => null;`).join('\n'),
    '../../platform/electron/core': `export const invoke = async () => ({
      mode: 'installed',
      entry: 'C:/PaperQuay/server.cjs',
      entryExists: true,
      command: 'PaperQuay.exe',
      args: [],
      env: {},
      dataDir: 'C:/PaperQuay/data',
      nodeVersion: '22.18.0',
      embeddedNodeSatisfiesSqlite: true,
      systemNodeVersion: '22.18.0',
      systemNodeSatisfiesSqlite: true,
      launchHint: '',
      snippets: { proma: '{}', claude: '{}', codex: '' },
      envFreeLauncher: { supported: false },
    });`,
    '../../services/desktop': `export const listApprovedRoots = async () => ({ roots: [] });
      export const revokeApprovedRoot = async () => ({ revoked: true, roots: [] });
      export const getPathAuthorizationStatus = async () => null;
      export const openExternalUrl = async () => {};
      export const pruneMineruCacheOrphans = async () => ({ orphanCount: 0 });
      export const selectDirectory = async () => null;
      export const previewMcpClientSync = async () => ({ ok: true, items: [] });
      export const runMcpHealthProbe = async () => ({ ok: true, checkedAt: '', totalDurationMs: 0, probes: {}, rows: [] });
      export const syncMcpClientConfigs = async () => ({ ok: true, updatedCount: 0, skippedCount: 0, failedCount: 0, results: [] });
      export const syncMcpBundledSkills = async () => ({ ok: true, updatedCount: 0, skippedCount: 0, failedCount: 0, results: [] });`,
    '../../services/notes': `export const getNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
      export const updateNotesVaultSettings = async (settings) => ({ dir: settings.dir, updatedAtMs: 1 });`,
    '../../services/rag': 'export const testRagEmbeddingEndpoint = async () => ({ ok: true });',
    '../../services/summarySource': "export const resolveSummaryOutputLanguage = () => 'zh-CN';",
    '../../services/translation': "export const translateTextMicrosoftFree = async () => 'ok';",
    '../../services/storageGovernance': "export const resolveEffectiveMineruCacheDir = async () => '';",
    '../../app/settings/BackupTransferSection': 'export const BackupTransferSection = () => null;',
    '../../app/settings/StorageGovernanceSection': 'export const StorageGovernanceSection = () => null;',
    './PdfNamingSettingsSection': 'export default function PdfNamingSettingsSection() { return null; }',
    '../../app/settings/UpdateSettingsSection': 'export const UpdateSettingsSection = () => null;',
    '../../ui/confirmHost': 'export const confirmAction = async () => true;',
    '../../ui/toast': 'export const toast = () => {};',
  },
);

function escapeAttrSelector(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function hasAccessibleName(control: HTMLElement, root: ParentNode): boolean {
  const ariaLabel = control.getAttribute('aria-label')?.trim();
  if (ariaLabel) return true;

  const labelledBy = control.getAttribute('aria-labelledby')?.trim();
  if (labelledBy) {
    const resolved = labelledBy
      .split(/\s+/)
      .map((id) => root.querySelector(`[id="${escapeAttrSelector(id)}"]`)?.textContent?.trim() ?? '')
      .join(' ')
      .trim();
    if (resolved) return true;
  }

  const id = control.getAttribute('id')?.trim();
  if (id) {
    const explicitLabel = root.querySelector(`label[for="${escapeAttrSelector(id)}"]`);
    if (explicitLabel?.textContent?.trim()) return true;
  }

  const wrappingLabel = control.closest('label');
  if (wrappingLabel?.textContent?.trim()) return true;

  return false;
}

test('RDR-06: HtmlAnswerFrame subscribes to useThemeStore and switches srcDoc between light and dark palettes', async () => {
  const { HtmlAnswerFrame, buildSandboxHtml, HTML_ANSWER_THEME_TOKENS, useThemeStore } =
    await htmlAnswerBundlePromise;

  const lightDoc = buildSandboxHtml('<p>Hello <a href="https://example.org">world</a></p>', undefined, 'light');
  const darkDoc = buildSandboxHtml('<p>Hello <a href="https://example.org">world</a></p>', undefined, 'dark');
  assert.match(lightDoc, /data-theme="light"/);
  assert.match(lightDoc, /color-scheme:\s*light;/);
  assert.match(lightDoc, new RegExp(HTML_ANSWER_THEME_TOKENS.light.text));
  assert.match(darkDoc, /data-theme="dark"/);
  assert.match(darkDoc, /color-scheme:\s*dark;/);
  assert.match(darkDoc, new RegExp(HTML_ANSWER_THEME_TOKENS.dark.text));
  assert.match(darkDoc, new RegExp(HTML_ANSWER_THEME_TOKENS.dark.link));

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      useThemeStore.getState().setMode('light');
      root.render(React.createElement(HtmlAnswerFrame, { content: '<section><h2>Summary</h2><p>Body</p></section>' }));
    });
    const iframe = container.querySelector('iframe') as HTMLIFrameElement | null;
    assert.ok(iframe, 'HtmlAnswerFrame must render an iframe');
    assert.equal(iframe.getAttribute('data-pq-html-theme'), 'light');
    assert.match(iframe.getAttribute('srcdoc') ?? '', /color-scheme:\s*light;/);

    await act(async () => {
      useThemeStore.getState().setMode('dark');
    });
    assert.equal(iframe.getAttribute('data-pq-html-theme'), 'dark');
    assert.match(iframe.getAttribute('srcdoc') ?? '', /color-scheme:\s*dark;/);
    assert.match(iframe.getAttribute('srcdoc') ?? '', new RegExp(HTML_ANSWER_THEME_TOKENS.dark.text));
  } finally {
    await act(async () => {
      useThemeStore.getState().setMode('light');
      root.unmount();
    });
    container.remove();
  }
});

test('RDR-06: resolveNoteHighlightColors maps all NOTE_COLORS and arbitrary pastel fallbacks cleanly', () => {
  assert.equal(NOTE_COLORS.length, 6);
  for (const option of NOTE_COLORS) {
    assert.deepEqual(resolveNoteHighlightColors(option.value, 'light'), {
      background: option.value,
      text: option.lightText,
    });
    assert.deepEqual(resolveNoteHighlightColors(option.value.toUpperCase(), 'dark'), {
      background: option.darkBackground,
      text: option.darkText,
    });
  }
  assert.deepEqual(resolveNoteHighlightColors('#fff3b0', 'dark'), {
    background: '#fff3b0',
    text: NOTE_HIGHLIGHT_FALLBACK_INK,
  });
  assert.deepEqual(resolveNoteHighlightColors(undefined, 'dark'), {
    background: NOTE_COLORS[0].darkBackground,
    text: NOTE_COLORS[0].darkText,
  });
});

test('UI-01: hasOpenDialog tracks nested dialogs and blocks Ctrl+W and Ctrl+K from piercing modal Dialogs', async () => {
  const { Dialog, DIALOG_OPEN_EVENT, hasOpenDialog, dispatchGlobalShortcutEvent, registerCommands } =
    await dialogAndCommandsBundlePromise;

  let closeTabCalls = 0;
  let paletteCalls = 0;
  let dialogOpenEvents = 0;
  const onDialogOpen = () => {
    dialogOpenEvents += 1;
  };
  window.addEventListener(DIALOG_OPEN_EVENT, onDialogOpen);

  const unregister = registerCommands([
    {
      id: 'tabs.close',
      title: 'Close Tab',
      shortcut: 'mod+w',
      run: () => {
        closeTabCalls += 1;
      },
    },
  ]);

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  const dispatchShortcut = (key: string) => {
    let prevented = false;
    const handled = dispatchGlobalShortcutEvent(
      {
        key,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: null,
        preventDefault: () => {
          prevented = true;
        },
      },
      {
        mac: false,
        onCommandPalette: () => {
          paletteCalls += 1;
        },
      },
    );
    return { handled, prevented };
  };

  try {
    assert.equal(hasOpenDialog(), false, 'starts with no open dialogs');
    assert.equal(dispatchShortcut('w').handled, true);
    assert.equal(closeTabCalls, 1);
    assert.equal(dispatchShortcut('k').handled, true);
    assert.equal(paletteCalls, 1);

    // Open outer modal dialog.
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            Dialog,
            { open: true, onClose: () => {}, labelledBy: 'outer-title' },
            React.createElement('h2', { id: 'outer-title' }, 'Outer Dialog'),
          ),
          React.createElement(
            Dialog,
            { open: false, onClose: () => {}, labelledBy: 'inner-title' },
            React.createElement('h2', { id: 'inner-title' }, 'Inner Dialog'),
          ),
        ),
      );
    });

    assert.equal(hasOpenDialog(), true);
    assert.equal(dialogOpenEvents, 1, 'DIALOG_OPEN_EVENT must dispatch via cross-realm EventCtor');
    assert.equal(dispatchShortcut('w').handled, false, 'Ctrl+W must be blocked while modal dialog is open');
    assert.equal(dispatchShortcut('k').handled, false, 'Ctrl+K must be blocked while modal dialog is open');
    assert.equal(closeTabCalls, 1);
    assert.equal(paletteCalls, 1);

    // Open nested inner dialog, then close only inner dialog -> outer dialog keeps guard active.
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            Dialog,
            { open: true, onClose: () => {}, labelledBy: 'outer-title' },
            React.createElement('h2', { id: 'outer-title' }, 'Outer Dialog'),
          ),
          React.createElement(
            Dialog,
            { open: true, onClose: () => {}, labelledBy: 'inner-title' },
            React.createElement('h2', { id: 'inner-title' }, 'Inner Dialog'),
          ),
        ),
      );
    });
    assert.equal(hasOpenDialog(), true);
    assert.equal(dialogOpenEvents, 2);

    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(
            Dialog,
            { open: true, onClose: () => {}, labelledBy: 'outer-title' },
            React.createElement('h2', { id: 'outer-title' }, 'Outer Dialog'),
          ),
          React.createElement(
            Dialog,
            { open: false, onClose: () => {}, labelledBy: 'inner-title' },
            React.createElement('h2', { id: 'inner-title' }, 'Inner Dialog'),
          ),
        ),
      );
    });
    assert.equal(hasOpenDialog(), true, 'closing nested dialog must keep outer dialog in stack');
    assert.equal(dispatchShortcut('w').handled, false);

    // Close outer dialog -> shortcuts resume.
    await act(async () => {
      root.render(
        React.createElement(
          Dialog,
          { open: false, onClose: () => {}, labelledBy: 'outer-title' },
          React.createElement('h2', { id: 'outer-title' }, 'Outer Dialog'),
        ),
      );
    });
    assert.equal(hasOpenDialog(), false);
    assert.equal(dispatchShortcut('w').handled, true);
    assert.equal(dispatchShortcut('k').handled, true);
    assert.equal(closeTabCalls, 2);
    assert.equal(paletteCalls, 2);

    // Unmounting an open dialog directly must clean up the stack.
    await act(async () => {
      root.render(
        React.createElement(
          Dialog,
          { open: true, onClose: () => {}, labelledBy: 'unmount-title' },
          React.createElement('h2', { id: 'unmount-title' }, 'Unmount Dialog'),
        ),
      );
    });
    assert.equal(hasOpenDialog(), true);
    await act(async () => root.unmount());
    assert.equal(hasOpenDialog(), false);
  } finally {
    window.removeEventListener(DIALOG_OPEN_EVENT, onDialogOpen);
    unregister();
    container.remove();
  }
});

test('UI-01: NoteEditorHeader tags button exposes tag count in aria-label and hides decorative badge span', async () => {
  const { NoteEditorHeader, localizeNoteText, AppLocaleProvider } = await noteToolbarBundlePromise;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  const renderHeader = async (locale: 'zh-CN' | 'en-US', currentTags: string[]) => {
    const l = <T,>(zh: T, en: T) => (locale === 'en-US' ? en : zh);
    const tagEditorRef = { current: null };
    await act(async () => {
      root.render(
        React.createElement(
          AppLocaleProvider,
          { value: locale },
          React.createElement(NoteEditorHeader, {
            compact: false,
            text: localizeNoteText(l),
            title: 'Test Note',
            onTitleChange: () => {},
            saving: false,
            dirty: false,
            externalUpdateAvailable: false,
            onRefresh: () => {},
            tagText: currentTags.join(', '),
            onTagTextChange: () => {},
            tagEditorOpen: false,
            onTagEditorToggle: () => {},
            tagEditorRef,
            currentTags,
            tags: [],
          }),
        ),
      );
    });
  };

  try {
    await renderHeader('zh-CN', []);
    const titleInput = container.querySelector('input') as HTMLInputElement | null;
    assert.ok(titleInput?.getAttribute('aria-label'), 'note title input must have aria-label');
    let tagButton = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    assert.equal(tagButton?.getAttribute('aria-label'), '管理标签');
    assert.equal(container.querySelector('[data-testid="note-tag-count-badge"]'), null);

    await renderHeader('zh-CN', ['method', 'ablation']);
    tagButton = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    assert.equal(tagButton?.getAttribute('aria-label'), '管理标签 2 个');
    assert.equal(tagButton?.textContent?.trim(), '', 'tag button itself must not contain visible badge text');
    let badge = container.querySelector('[data-testid="note-tag-count-badge"]');
    assert.ok(badge, 'numeric badge span must render when tags exist');
    assert.equal(badge.getAttribute('aria-hidden'), 'true');
    assert.equal(badge.textContent?.trim(), '2');
    assert.match(badge.className, /bg-\[var\(--pq-accent-button-bg\)\]/);

    await renderHeader('en-US', Array.from({ length: 12 }, (_, idx) => `t${idx}`));
    tagButton = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    assert.equal(tagButton?.getAttribute('aria-label'), 'Manage tags 12');
    assert.equal(tagButton?.textContent?.trim(), '');
    badge = container.querySelector('[data-testid="note-tag-count-badge"]');
    assert.equal(badge?.getAttribute('aria-hidden'), 'true');
    assert.equal(badge?.textContent?.trim(), '9+');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('UI-01: SettingsOptionGroup supports WAI-ARIA arrow/Home/End roving focus and skips disabled options', async () => {
  const { SettingsOptionGroup } = await settingsBundlePromise;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  let currentValue = 'a';
  const changes: string[] = [];

  const renderGroup = async (value: string) => {
    currentValue = value;
    await act(async () => {
      root.render(
        React.createElement(SettingsOptionGroup, {
          ariaLabel: 'Mode',
          value,
          options: [
            { value: 'a', label: 'Option A' },
            { value: 'b', label: 'Option B', disabled: true },
            { value: 'c', label: 'Option C' },
            { value: 'd', label: 'Option D' },
          ],
          onChange: (next: string) => {
            changes.push(next);
            currentValue = next;
          },
        }),
      );
    });
  };

  try {
    await renderGroup('a');
    const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    assert.equal(radios.length, 4);
    assert.equal(radios[0].tabIndex, 0);
    assert.equal(radios[1].disabled, true);
    assert.equal(radios[1].getAttribute('aria-disabled'), 'true');
    assert.equal(radios[1].tabIndex, -1);
    assert.equal(radios[2].tabIndex, -1);

    // Clicking disabled option is ignored.
    await act(async () => {
      radios[1].click();
    });
    assert.deepEqual(changes, []);

    // ArrowRight from Option A skips disabled Option B -> Option C.
    radios[0].focus();
    await act(async () => {
      radios[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    assert.equal(currentValue, 'c');
    assert.equal(document.activeElement, radios[2]);
    await renderGroup(currentValue);

    // End jumps to Option D.
    await act(async () => {
      radios[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    assert.equal(currentValue, 'd');
    assert.equal(document.activeElement, radios[3]);
    await renderGroup(currentValue);

    // ArrowDown from Option D wraps to Option A.
    await act(async () => {
      radios[3].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    assert.equal(currentValue, 'a');
    assert.equal(document.activeElement, radios[0]);
    await renderGroup(currentValue);

    // ArrowLeft from Option A wraps backwards to Option D.
    await act(async () => {
      radios[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    assert.equal(currentValue, 'd');
    assert.equal(document.activeElement, radios[3]);
    await renderGroup(currentValue);

    // Home jumps to Option A.
    await act(async () => {
      radios[3].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    assert.equal(currentValue, 'a');
    assert.equal(document.activeElement, radios[0]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('UI-01: all controls in Models, MCP, and Summary/QA settings sections have accessible names', async () => {
  const {
    McpSettingsSection,
    ReaderPreferencesModelsSection,
    ReaderPreferencesContent,
  } = await settingsBundlePromise;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const l = <T,>(zh: T) => zh;

  const baseSettings = {
    uiLanguage: 'zh-CN',
    notesVaultAutoSyncEnabled: false,
    notesVaultAutoSyncIntervalMinutes: 30,
    noteCitationStyle: 'gbt7714',
    mineruCacheDir: '',
    remotePdfDownloadDir: '',
    embeddingBaseUrl: '',
    embeddingModel: '',
    embeddingDimensions: 1536,
    embeddingRequestTimeoutSeconds: 30,
    embeddingBatchSize: 24,
    summaryModelPresetId: 'p1',
    translationModelPresetId: 'p1',
    selectionTranslationModelPresetId: 'p1',
    qaActivePresetId: 'p1',
    modelRuntimeConfigs: {},
    qaQuickTemplates: [
      { id: 't1', command: '/sum', label: 'Summary', prompt: 'Summarize this paper.' },
    ],
    qaCustomResearchSkills: [
      {
        id: 'custom-1',
        command: '/audit',
        label: 'Audit',
        labelEn: 'Audit',
        summary: 'Check claims',
        version: '1.0.0',
        allowedScopes: ['current'],
        recommendedRetrievalMode: 'single',
        minLocatorLevel: 'structure-grounded',
        noteExportPageKind: 'qa',
        outputMode: 'markdown',
        promptDelta: 'Verify claims carefully.',
        custom: true,
      },
    ],
    readerFontFamily: 'sans',
    compactReading: false,
    softPageShadow: false,
    autoLoadSiblingJson: false,
    smoothScroll: false,
    enablePdfReadingHeatmap: false,
    showBlockMeta: false,
    hidePageDecorationsInBlockView: false,
    showLibraryReadingHeatmap: false,
    autoMineruParse: false,
    autoGenerateSummary: false,
    libraryBatchConcurrency: 2,
    mineruApiBaseUrl: '',
    mineruModelVersion: 'vlm',
    mineruLanguage: 'auto',
    mineruOcrMode: 'auto',
    localRagEnabled: true,
    localRagTopK: 6,
    qaQueryRewriteEnabled: true,
    qaRetrievalMode: 'adaptive',
    qaMaxRounds: 4,
    ragSourceMode: 'mineru-preferred',
    ragAutoIndexAfterParse: true,
    ragAutoRetryFailed: true,
    ragAutoRetryMaxAttempts: 2,
    ragAutoRetryIntervalMinutes: 30,
    summarySourceMode: 'mineru-markdown',
    summaryOutputLanguage: 'follow-ui',
    qaSourceMode: 'mineru-markdown',
    translationProvider: 'openai',
    selectionTranslationProvider: 'openai',
    translationSourceLanguage: 'English',
    translationTargetLanguage: 'Chinese',
    translationBatchSize: 4,
    translationConcurrency: 2,
    translationRequestsPerMinute: 30,
    translationGlossary: '',
    translationStyleRules: '',
    qaAdditionalInstructions: '',
    summaryAdditionalInstructions: '',
    noteDistillOutputLanguage: 'follow-excerpt',
  };

  const presets = [
    {
      id: 'p1',
      label: 'DeepSeek Chat',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      apiMode: 'chat_completions',
      supportsTools: 'auto',
      supportsVision: false,
    },
  ];

  const assertAllControlsNamed = (sectionName: string) => {
    const controls = Array.from(
      container.querySelectorAll<HTMLElement>('input:not([type="hidden"]), select, textarea'),
    );
    assert.ok(controls.length > 0, `${sectionName} should render form controls`);
    for (const control of controls) {
      assert.equal(
        hasAccessibleName(control, container),
        true,
        `unlabeled control in ${sectionName}: ${control.outerHTML.slice(0, 160)}`,
      );
    }
  };

  try {
    // 1. Models section + expanded runtime params
    await act(async () => {
      root.render(
        React.createElement(ReaderPreferencesModelsSection, {
          active: true,
          l,
          uiLanguage: 'zh-CN',
          settings: baseSettings,
          qaModelPresets: presets,
          onSettingChange: () => {},
          onListLlmModels: async () => ({ endpoint: '', models: [] }),
          onTestLlmConnection: async () => ({ ok: true, endpoint: '', model: '', latencyMs: 1, message: 'ok' }),
          onQaModelPresetAdd: () => {},
          onQaModelPresetRemove: () => {},
          onQaModelPresetChange: () => {},
        }),
      );
    });
    const paramsButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '参数',
    );
    assert.ok(paramsButton, 'Params button must exist');
    await act(async () => {
      paramsButton.click();
    });
    assertAllControlsNamed('ReaderPreferencesModelsSection');

    // 2. MCP section (also verifies disabled env-free option when unsupported)
    await act(async () => {
      root.render(React.createElement(McpSettingsSection, { active: true, l }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assertAllControlsNamed('McpSettingsSection');
    const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    assert.equal(radios.length, 2);
    assert.equal(radios[1].disabled, true, 'unsupported env-free option must be disabled');

    // 3. Summary & QA section (includes Quick Templates + Custom Research Modes)
    const noop = () => {};
    await act(async () => {
      root.render(
        React.createElement(ReaderPreferencesContent, {
          activeSection: 'summaryQa',
          l,
          settingsState: {
            settings: baseSettings,
            onSettingChange: noop,
            onSelectMineruCacheDir: noop,
            onSelectRemotePdfDownloadDir: noop,
          },
          libraryContext: {
            librarySettings: null,
            zoteroLocalDataDir: '',
            zoteroApiKey: '',
            zoteroUserId: '',
            libraryLoading: false,
            onNativeLibrarySettingsChange: noop,
            onSelectLibraryStorageDir: noop,
            onSelectTranslatedPdfStorageDir: noop,
            onZoteroLocalDataDirChange: noop,
            onZoteroApiKeyChange: noop,
            onZoteroUserIdChange: noop,
            onDetectLocalZotero: noop,
            onSelectLocalZoteroDir: noop,
            onReloadLocalZotero: noop,
            onImportLocalZotero: noop,
            onEnrichAllLibraryMetadata: noop,
          },
          modelSettings: {
            mineruApiToken: '',
            embeddingApiKey: '',
            qaModelPresets: presets,
            onMineruApiTokenChange: noop,
            onEmbeddingApiKeyChange: noop,
            onListLlmModels: async () => ({ endpoint: '', models: [] }),
            onTestLlmConnection: async () => ({ ok: true, endpoint: '', model: '', latencyMs: 1, message: 'ok' }),
            onQaModelPresetAdd: noop,
            onQaModelPresetRemove: noop,
            onQaModelPresetChange: noop,
          },
          translationState: {
            translationApiKey: '',
          },
          batchActions: {
            batchMineruProgress: { running: false, paused: false, total: 0, completed: 0, succeeded: 0, failed: 0, skipped: 0 },
            batchSummaryProgress: { running: false, paused: false, total: 0, completed: 0, succeeded: 0, failed: 0, skipped: 0 },
            onBatchMineruParse: noop,
            onBatchGenerateSummaries: noop,
            onToggleBatchMineruPause: noop,
            onCancelBatchMineru: noop,
            onToggleBatchSummaryPause: noop,
            onCancelBatchSummary: noop,
          },
          ragState: {
          },
        }),
      );
    });
    assertAllControlsNamed('ReaderPreferencesContent(summaryQa)');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('RDR-03: empty research choices stay in one column and expose both scope and input requirements', () => {
  const modeBar = readFileSync(path.resolve('src/features/reader/chat/QaResearchModeBar.tsx'), 'utf8');
  assert.match(modeBar, /data-testid="qa-empty-research-modes" className="grid grid-cols-1 gap-2"/);
  const emptyGrid = modeBar.slice(modeBar.indexOf('export function QaEmptyResearchModeGrid'), modeBar.indexOf('export function QaComposerAttachmentsStrip'));
  assert.match(emptyGrid, /aria-pressed=\{active\}/);
  assert.match(emptyGrid, /<ResearchSkillBadges skill=\{skill\} l=\{l\}/);
});
