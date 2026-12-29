import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import type { PdfSource } from '../src/types/reader.ts';
import { getPdfSourceSignature } from '../src/features/pdf/pdfDocumentSource.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const React = require('react');
const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;

type Hook = { value?: any; deps?: unknown[]; setter?: (value: any) => void;
  effect?: () => void | (() => void); cleanup?: void | (() => void); pending?: boolean };
type Element = { type?: any; props?: any; ref?: { current: any } };
const sameDeps = (before?: unknown[], after?: unknown[]) =>
  Boolean(before && after && before.length === after.length && before.every((value, index) => Object.is(value, after[index])));

class Host {
  nodeType = 1;
  style: Record<string, string> = { position: '', scrollBehavior: '' };
  dataset: Record<string, string> = {};
  offsetTop = 0;
  pages = new Map<number, Host>();
  overlay: Host | null = null;
  textContent = '';
  clientHeight = 800;
  clientWidth = 600;
  scrollHeight = 12_000;
  scrollWidth = 600;
  scrollTop = 0;
  scrollLeft = 0;
  addEventListener() {}
  removeEventListener() {}
  querySelector(selector: string): Host | null {
    if (selector === '.paperquay-page-overlay-host') return this.overlay;
    const match = selector.match(/^\.page\[data-page-number="(\d+)"\]$/);
    return match ? this.pages.get(Number(match[1])) ?? null : null;
  }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  scrollTo({ top, left }: { top: number; left: number }) { this.scrollTop = top; this.scrollLeft = left; }
}

// Exercise the component's hooks and passive-effect cleanup without a browser or
// PDF renderer. Child UI is left unrendered; its host refs still mount normally.
class Lifecycle {
  hooks: Hook[] = [];
  cursor = 0;
  dirty = false;
  mounted = true;
  props: any;
  tree: Element | null = null;
  hosts = new Map<object, Host>();
  component: (props: any) => Element;

  constructor(component: (props: any) => Element, props: any) {
    this.component = component;
    this.props = props;
  }

  slot() { return this.hooks[this.cursor++] ?? (this.hooks[this.cursor - 1] = {}); }

  useState = (initial: any) => {
    const hook = this.slot();
    if (!hook.setter) {
      hook.value = typeof initial === 'function' ? initial() : initial;
      hook.setter = (next) => {
        if (!this.mounted) return;
        const value = typeof next === 'function' ? next(hook.value) : next;
        if (!Object.is(value, hook.value)) { hook.value = value; this.dirty = true; }
      };
    }
    return [hook.value, hook.setter];
  };

  useRef = (initial: any) => {
    const hook = this.slot();
    return hook.value ?? (hook.value = { current: initial });
  };

  useMemo = (factory: () => any, deps?: unknown[]) => {
    const hook = this.slot();
    if (!sameDeps(hook.deps, deps)) { hook.value = factory(); hook.deps = deps; }
    return hook.value;
  };

  useCallback = (callback: (...args: any[]) => any, deps?: unknown[]) => this.useMemo(() => callback, deps);

  useEffect = (effect: () => void | (() => void), deps?: unknown[]) => {
    const hook = this.slot();
    if (!sameDeps(hook.deps, deps)) { hook.effect = effect; hook.deps = deps; hook.pending = true; }
  };

  render(nextProps = this.props) {
    this.props = nextProps;
    this.cursor = 0;
    this.dirty = false;
    const previous = dispatcher.current;
    dispatcher.current = this;
    try { this.tree = this.component(this.props); }
    finally { dispatcher.current = previous; }
    return this.tree;
  }

  commit() {
    const mountedRefs = new Set<object>();
    visit(this.tree, (element) => {
      if (!element.ref || typeof element.ref !== 'object') return;
      mountedRefs.add(element.ref);
      const host = this.hosts.get(element.ref) ?? new Host();
      this.hosts.set(element.ref, host);
      element.ref.current = host;
    });
    for (const ref of this.hosts.keys()) if (!mountedRefs.has(ref)) (ref as any).current = null;
    const pending = this.hooks.filter((hook) => hook.pending);
    for (const hook of pending) { (hook.cleanup as (() => void) | undefined)?.(); hook.pending = false; }
    for (const hook of pending) hook.cleanup = hook.effect?.();
  }

  flush() {
    for (let pass = 0; pass < 30; pass++) {
      this.render(); this.commit();
      if (!this.dirty) return;
    }
    assert.fail('The component did not settle after 30 synchronous renders');
  }

  async settle() {
    // Drain the dynamic viewer import and the controlled PDF promise, then
    // commit any state updates. No elapsed-time assumption is needed.
    for (let pass = 0; pass < 5; pass++) { await Promise.resolve(); this.flush(); }
  }

  unmount() {
    this.mounted = false;
    for (const hook of this.hooks) (hook.cleanup as (() => void) | undefined)?.();
  }

  get pageCount() {
    let count: number | undefined;
    visit(this.tree, (element) => {
      if (element.type?.name === 'PdfViewerToolbar') count = element.props.pageCount;
    });
    assert.notEqual(count, undefined, 'The actual viewer toolbar should be mounted');
    return count;
  }
}

function visit(value: any, callback: (element: Element) => void) {
  if (Array.isArray(value)) { for (const child of value) visit(child, callback); return; }
  if (!value || typeof value !== 'object' || !value.props) return;
  callback(value);
  visit(value.props.children, callback);
}

type LoadingTask = { init: any; promise: Promise<any>; resolve: (value: any) => void;
  reject: (error: Error) => void;
  destroyed: boolean; destroy: () => void };

const bundlePromise = build({
  entryPoints: ['src/features/pdf/PdfViewer.tsx'], bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', write: false, logLevel: 'silent', loader: { '.css': 'empty' },
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  plugins: [{ name: 'controlled-pdf-lifecycle', setup(builder) {
    const fixtures: Record<string, string> = {
      'pdfjs-dist': `export const getDocument = __pdf.getDocument;
        export const GlobalWorkerOptions = {};
        export const AnnotationMode = {ENABLE_FORMS: 1};
        export const AnnotationEditorType = {NONE: 0, FREETEXT: 3, HIGHLIGHT: 9, INK: 15};
        export class AnnotationEditorUIManager {}
        export const AnnotationEditorParamsType = {};`,
      'pdfjs-dist/web/pdf_viewer.mjs': `export const EventBus = __pdf.EventBus;
        export const PDFLinkService = __pdf.PDFLinkService;
        export const PDFViewer = __pdf.PDFViewer;`,
      pdfBlockCrop: `export const getPdfBlockCropDataUrl = async () => null;
        export const usePdfBlockCrop = () => ({dataUrl: null, loading: false, error: null});`,
      'lucide-react': `export function Bookmark() {} export function FilePlus2() {} export function Images() {} export function ListTree() {} export function MessageSquare() {}`,
      uiLanguage: `export const useLocaleText = () => __locale;`,
      useWheelScrollDelegate: `export const useWheelScrollDelegate = () => undefined;`,
      pdfReadingHeatmap: `export const usePdfReadingHeatmap = () => ({heatmap: null, maxBinMs: 0});
        export const getPdfReadingProgressRatio = () => 0;`,
      desktop: `export function approveWritePath() {} export function selectSavePdfPath() {} export function writeLocalBinaryFile() {}`,
      mineru: `export const extractTranslatableMarkdownFromMineruBlock = () => '';
        export const extractTextFromMineruBlock = () => '';
        export const extractMineruHeadingLevel = () => null;
        export const extractMineruHeadingText = () => '';
        export const resolveMineruBlockContentSource = () => null;`,
      EmptyState: `export default function EmptyState() {}`,
      ContextMenu: `export function ContextMenu() {}`,
      PdfAnnotationLayer: `
        export const usePdfNotes = () => ({ paperId: null, notes: [] });
        export const PdfAnnotationLayer = () => null;
        export const PdfSelectionActions = () => null;
        export const exportFlattenedPdf = async () => {};
      `,
      PdfAnnotationsBookmarksSidebar: 'export const PdfAnnotationsBookmarksSidebar = () => null;',
      PdfPageOverlay: `export function PdfPageOverlay() {}`,
      PdfFindBar: `export const INITIAL_PDF_FIND_MATCH_STATE = { current: 0, total: 0, pending: false, notFound: false, wrapped: false };
        export const dispatchPdfFindClose = () => false;
        export const dispatchPdfFindQuery = () => false;
        export const normalizePdfFindMatchesCount = (c) => ({ current: c?.current ?? 0, total: c?.total ?? 0 });
        export const reducePdfFindControlState = (s) => s;
        export function PdfFindBar() { return null; }`,
      PdfAreaCropOverlay: `export function PdfAreaCropOverlay() { return null; }`,
      appSettingsCache: `export const getPdfReadingAppearancePreference = () => 'original';
        export const savePdfReadingAppearancePreference = async () => ({ ok: true, snapshot: null });
        export const subscribeAppSettings = () => () => {};`,
      PdfReadingHeatmapBar: `export function PdfReadingHeatmapBar() {}`,
      PdfThumbnailSidebar: `export function PdfThumbnailSidebar() {}`,
      PdfOutlinePanel: `export function PdfOutlinePanel() {}`,
      PdfViewerToolbar: `export function PdfViewerToolbar() {}`,
    };
    builder.onResolve({ filter: /.*/ }, (args) => {
      const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
      const fixture = fixtures[args.path] ?? fixtures[name];
      return fixture ? { path: args.path in fixtures ? args.path : name, namespace: 'lifecycle-fixture' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'lifecycle-fixture' }, (args) => ({ contents: fixtures[args.path], loader: 'js' }));
  } }],
});

const readingStageBundlePromise = build({
  entryPoints: ['src/features/reader/ReaderWorkspace.tsx'], bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', write: false, logLevel: 'silent', loader: { '.css': 'empty' },
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  plugins: [{ name: 'reading-stage-fixtures', setup(builder) {
    const fixtures: Record<string, string> = {
      PdfViewer: 'export default function PdfViewer() {}',
      BlockViewer: 'export default function BlockViewer() {}',
      TranslatedPdfPane: 'export default function TranslatedPdfPane() {}',
      readerWorkspaceOverview: 'export function ReaderWorkspaceOverview() {}',
      readerWorkspaceHeader: 'export function ReaderWorkspaceHeader() {}',
      readerWorkspaceOverlays: 'export function FloatingAssistantPanel() {} export function SelectionQuickActions() {}',
      MineruReparseDialog: 'export function MineruReparseDialog() {}',
      uiLanguage: 'export const useLocaleText = () => (zh) => zh;',
      'lucide-react': 'export function Minimize2() {}',
    };
    builder.onResolve({ filter: /.*/ }, (args) => {
      const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
      return fixtures[name] ? { path: name, namespace: 'reading-stage-fixture' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'reading-stage-fixture' }, (args) => ({ contents: fixtures[args.path], loader: 'js' }));
  } }],
});

const translatedPaneBundlePromise = build({
  entryPoints: ['src/features/reader/TranslatedPdfPane.tsx'], bundle: true, platform: 'node', format: 'cjs',
  jsx: 'automatic', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  plugins: [{ name: 'translated-pane-fixtures', setup(builder) {
    const fixtures: Record<string, string> = {
      PdfViewer: 'export default function PdfViewer() {}',
      uiLanguage: 'export const useLocaleText = () => (zh) => zh;',
      'lucide-react': 'export function MoreHorizontal() {} export function Check() {} export function BookCopy() {} export function FilePlus2() {} export function Link2() {} export function Maximize2() {} export function Minus() {} export function Plus() {} export function Sparkles() {} export function Unlink2() {}',
    };
    builder.onResolve({ filter: /.*/ }, (args) => {
      const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
      return fixtures[name] ? { path: name, namespace: 'translated-pane-fixture' } : undefined;
    });
    builder.onLoad({ filter: /.*/, namespace: 'translated-pane-fixture' }, (args) => ({ contents: fixtures[args.path], loader: 'js' }));
  } }],
});

async function createReadingStage() {
  const module = { exports: {} as any };
  const bundle = await readingStageBundlePromise;
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const props = {
    readingViewMode: 'pdf-compare', originalPdfPath: 'C:/fixture/original.pdf',
    pdfSource: { kind: 'local-path', path: 'C:/fixture/translated.pdf' }, pdfData: null,
    currentDocument: { workspaceId: 'fixture', itemKey: 'fixture', translatedPdfPath: 'C:/fixture/translated.pdf' },
    notes: [], annotations: [], blocks: [], layoutRef: { current: null }, leftPaneWidthRatio: 0.5,
    onPdfScrollPositionChange() {}, onPdfReadingHeatmapChange() {}, onTextSelect() {},
    onPdfBlockHover() {}, onPdfBlockSelect() {},
  };
  const stage = new Lifecycle(module.exports.ReadingStage, props);
  stage.flush();
  const leftProps = () => {
    let found: any;
    visit(stage.tree, (element) => { if (element.type?.name === 'PdfViewer') found = element.props; });
    assert.ok(found, 'ReadingStage should render the left PDF viewer');
    return found;
  };
  return { stage, leftProps };
}

async function createViewer(onPageCountChange: (count: number) => void, initialProps: any = {}) {
  const tasks: LoadingTask[] = [];
  const attached: number[] = [];
  const navigation: number[] = [];
  const viewers: any[] = [];
  const observers: Array<{ targets: Set<Host>; callback: () => void }> = [];
  const buses: Array<{ dispatch: (name: string, event: any) => void }> = [];
  const __pdf = {
    getDocument(init: any) {
      let resolve!: (value: any) => void;
      let reject!: (error: Error) => void;
      const task: LoadingTask = { init, promise: new Promise((done, fail) => { resolve = done; reject = fail; }),
        resolve: (value) => resolve(value), reject: (error) => reject(error), destroyed: false, destroy() { this.destroyed = true; } };
      tasks.push(task);
      return task;
    },
    EventBus: class {
      listeners = new Map<string, (event: any) => void>();
      constructor() { buses.push(this); }
      on(name: string, callback: (event: any) => void) { this.listeners.set(name, callback); }
      off(name: string) { this.listeners.delete(name); }
      dispatch(name: string, event: any) { this.listeners.get(name)?.(event); }
    },
    PDFLinkService: class { setViewer() {} setDocument() {} },
    PDFViewer: class {
      pagesCount = 0;
      scaleValue = 'page-width';
      updateCalls = 0;
      get currentScaleValue() { return this.scaleValue; }
      set currentScaleValue(value: string) { this.scaleValue = value; this.fitWidths.push(this.options.container.clientWidth); }
      fitWidths: number[] = [];
      options: any;
      constructor(options: any) { this.options = options; viewers.push(this); }
      setDocument(document: any) { this.pagesCount = document?.numPages ?? 0; if (document) attached.push(document.numPages); }
      scrollPageIntoView({ pageNumber }: { pageNumber: number }) { navigation.push(pageNumber); }
      cleanup() {} update() { this.updateCalls += 1; }
    },
  };
  const storage = { getItem: () => null, setItem() {} };
  let sequence = 0;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const listeners = new Map<string, Set<(event: any) => void>>();
  const window = {
    localStorage: storage,
    addEventListener(type: string, callback: (event: any) => void) {
      const current = listeners.get(type) ?? new Set();
      current.add(callback);
      listeners.set(type, current);
    },
    removeEventListener(type: string, callback: (event: any) => void) {
      listeners.get(type)?.delete(callback);
    },
    dispatchEvent(event: { type: string }) {
      for (const callback of [...(listeners.get(event.type) ?? [])]) callback(event);
      return true;
    },
    getSelection: () => null,
    requestAnimationFrame(callback: () => void) { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
    setTimeout(callback: () => void, delay = 0) {
      const id = ++sequence;
      timers.set(id, { callback, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const runFrames = () => {
    for (let pass = 0; pass < 20; pass++) {
      if (frames.size === 0) return;
      const callbacks = [...frames.values()]; frames.clear();
      for (const callback of callbacks) callback();
    }
    assert.fail('The viewer did not settle after 20 animation frames');
  };
  const runTimers = (maxDelayMs = Infinity) => {
    const due = [...timers.entries()].filter(([, entry]) => entry.delay <= maxDelayMs);
    for (const [id] of due) timers.delete(id);
    for (const [, entry] of due) entry.callback();
  };
  const bodyClasses = new Set<string>();
  const body = {
    style: { userSelect: '', cursor: '' },
    classList: {
      add(value: string) { bodyClasses.add(value); },
      remove(value: string) { bodyClasses.delete(value); },
      contains(value: string) { return bodyClasses.has(value); },
    },
  };
  const document = {
    body,
    addEventListener() {},
    removeEventListener() {},
    elementsFromPoint: () => [],
  };
  class Observer {
    targets = new Set<Host>();
    callback: () => void;
    constructor(callback: () => void) { this.callback = callback; observers.push(this); }
    observe(host: Host) { this.targets.add(host); }
    unobserve(host: Host) { this.targets.delete(host); }
    disconnect() { this.targets.clear(); }
  }
  const module = { exports: {} as any };
  const bundle = await bundlePromise;
  new Function('require', 'module', 'exports', '__pdf', '__locale', 'window', 'localStorage', 'document',
    'ResizeObserver', 'MutationObserver', 'Node', 'Element', 'HTMLElement', bundle.outputFiles[0].text)(
    require, module, module.exports, __pdf, (zh: string) => zh, window, storage, document,
    Observer, Observer, Host, Host, Host,
  );
  const source: PdfSource = { kind: 'local-path', path: 'C:/fixture/paper-a.pdf' };
  const lifecycle = new Lifecycle(module.exports.default.type, { source, pdfData: null, blocks: [], annotations: [],
    activeBlockId: null, hoveredBlockId: null, activeHighlight: null, onBlockHover() {}, onPageCountChange, ...initialProps });
  lifecycle.flush();
  await lifecycle.settle();
  assert.equal(tasks.length, 1, 'The real load effect should create a PDF.js loading task');
  return {
    body,
    document,
    lifecycle,
    tasks,
    attached,
    navigation,
    runFrames,
    runTimers,
    buses,
    viewers,
    observers,
    window,
  };
}

test('fit presets follow container resize while numeric zoom and loading tasks remain stable', async (t) => {
  const { lifecycle, tasks, buses, viewers, observers, runFrames } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47)); await lifecycle.settle();
  buses[0].dispatch('pagesinit', {}); await lifecycle.settle(); runFrames();
  const viewer = viewers[0];
  const container = viewer.options.container;
  const resize = observers.find((observer) => observer.targets.has(container));
  assert.ok(resize, 'the PDF viewport, not just page overlays, must be observed');
  const before = viewer.fitWidths.length;
  container.clientWidth = 400; resize.callback(); resize.callback(); runFrames();
  assert.deepEqual(viewer.fitWidths.slice(before), [400], 'coalesce resize events and recompute fit');
  viewer.currentScaleValue = '1.25';
  const numericBefore = viewer.fitWidths.length;
  container.clientWidth = 900; resize.callback(); runFrames();
  assert.equal(viewer.fitWidths.length, numericBefore, 'manual numeric zoom must be retained');
  viewer.currentScaleValue = 'page-width';
  lifecycle.render({ ...lifecycle.props, active: false }); lifecycle.commit(); lifecycle.flush();
  container.clientWidth = 700;
  lifecycle.render({ ...lifecycle.props, active: true }); lifecycle.commit(); lifecycle.flush(); runFrames();
  assert.equal(viewer.fitWidths.at(-1), 700, 'reactivation recomputes the current fit preset');
  assert.equal(tasks.length, 1);
  assert.equal(lifecycle.pageCount, 47);
});

test('pane resize previews fit without PDF.js updates and commits once on release', async (t) => {
  const harness = await createViewer(() => {});
  const { lifecycle, tasks, buses, viewers, observers, runFrames, runTimers } = harness;
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  buses[0].dispatch('pagesinit', {});
  await lifecycle.settle();
  runFrames();

  const pdfViewer = viewers[0];
  const container = pdfViewer.options.container;
  const resize = observers.find((observer) => observer.targets.has(container));
  assert.ok(resize);
  let viewerElement: Host | null = null;
  visit(lifecycle.tree, (element) => {
    if (element.props?.className === 'pdfViewer') viewerElement = element.ref?.current ?? null;
  });
  assert.ok(viewerElement, 'the PDF.js surface must be mounted');

  const fitBefore = pdfViewer.fitWidths.length;
  const updatesBefore = pdfViewer.updateCalls;
  harness.body.classList.add('pq-resizing');
  container.clientWidth = 400;
  resize.callback();
  assert.equal(pdfViewer.fitWidths.length, fitBefore, 'drag preview must not reapply PDF.js fit');
  assert.equal(pdfViewer.updateCalls, updatesBefore, 'drag preview must not call PDF.js update');
  assert.equal(viewerElement.dataset.pdfResizePreview, 'fit');
  assert.equal(viewerElement.style.transform, 'scale(0.6667)');

  container.clientWidth = 300;
  resize.callback();
  assert.equal(pdfViewer.fitWidths.length, fitBefore);
  assert.equal(pdfViewer.updateCalls, updatesBefore);
  assert.equal(viewerElement.style.transform, 'scale(0.5000)');

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  runFrames();
  // Frame 1 keeps CSS scale preview active before the 120ms debounced PDF.js redraw.
  assert.equal(pdfViewer.fitWidths.length, fitBefore, 'pre-debounce Frame 1 must keep CSS preview without PDF.js fit');
  assert.equal(pdfViewer.updateCalls, updatesBefore, 'pre-debounce Frame 1 must not redraw PDF.js yet');
  assert.equal(viewerElement.dataset.pdfResizePreview, 'fit');
  assert.equal(viewerElement.style.transform, 'scale(0.5000)');

  runTimers(120);
  runFrames();
  assert.deepEqual(pdfViewer.fitWidths.slice(fitBefore), [300], 'release applies fit once at the final width after 120ms debounce');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'release calls PDF.js update exactly once');
  assert.equal(viewerElement.style.transform, '');
  assert.equal(viewerElement.dataset.pdfResizePreview, undefined);

  pdfViewer.currentScaleValue = '1.25';
  const numericFitBefore = pdfViewer.fitWidths.length;
  const numericUpdatesBefore = pdfViewer.updateCalls;
  harness.body.classList.add('pq-resizing');
  container.clientWidth = 450;
  resize.callback();
  assert.equal(pdfViewer.fitWidths.length, numericFitBefore, 'numeric zoom survives resizing');
  assert.equal(pdfViewer.updateCalls, numericUpdatesBefore);
  assert.equal(viewerElement.style.transform, '', 'numeric zoom uses clipping rather than scaling preview');
  assert.equal(viewerElement.dataset.pdfResizePreview, 'frozen');

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  runFrames();
  assert.equal(pdfViewer.updateCalls, numericUpdatesBefore, 'numeric zoom defers redraw until 120ms debounce');
  runTimers(120);
  runFrames();
  assert.equal(pdfViewer.fitWidths.length, numericFitBefore);
  assert.equal(pdfViewer.updateCalls, numericUpdatesBefore + 1);
  assert.equal(viewerElement.style.transform, '');
  assert.equal(viewerElement.dataset.pdfResizePreview, undefined);
});

test('pagesinit during pane resize waits for release and applies PDF.js fit once', async (t) => {
  const harness = await createViewer(() => {});
  const { lifecycle, tasks, buses, viewers, runFrames } = harness;
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  runFrames();

  const pdfViewer = viewers[0];
  const updatesBefore = pdfViewer.updateCalls;
  const fitsBefore = pdfViewer.fitWidths.length;
  harness.body.classList.add('pq-resizing');
  buses[0].dispatch('pagesinit', {});
  await lifecycle.settle();
  runFrames();
  assert.equal(pdfViewer.fitWidths.length, fitsBefore, 'pagesinit fit waits for drag release');
  assert.equal(pdfViewer.updateCalls, updatesBefore, 'pagesinit update waits for drag release');

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  await lifecycle.settle();
  runFrames();
  assert.equal(pdfViewer.fitWidths.length, fitsBefore + 1, 'release applies pagesinit fit once');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'release applies pagesinit update once');
  assert.equal(pdfViewer.scaleValue, 'page-width');
});

test('toolbar zoom presets requested during pane resize apply once after release', async (t) => {
  const harness = await createViewer(() => {});
  const { lifecycle, tasks, buses, viewers, runFrames } = harness;
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  buses[0].dispatch('pagesinit', {});
  await lifecycle.settle();
  runFrames();

  const pdfViewer = viewers[0];
  const fitsBefore = pdfViewer.fitWidths.length;
  const updatesBefore = pdfViewer.updateCalls;
  const toolbar = childProps(lifecycle, 'PdfViewerToolbar');
  harness.body.classList.add('pq-resizing');
  toolbar.onZoomPresetChange('page-fit');
  assert.equal(pdfViewer.fitWidths.length, fitsBefore, 'zoom preset must wait during drag');
  assert.equal(pdfViewer.updateCalls, updatesBefore, 'zoom preset update must wait during drag');

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  await Promise.resolve();
  assert.equal(pdfViewer.fitWidths.length, fitsBefore + 1, 'release applies zoom preset once');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'release updates the viewer once');
  assert.equal(pdfViewer.scaleValue, 'page-fit');
  runFrames();
  assert.equal(pdfViewer.fitWidths.length, fitsBefore + 1, 'overlay commit must not fit again');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'overlay commit must not update again');
});

test('queued zoom absorbs a pending pane resize commit into one final fit and update', async (t) => {
  const harness = await createViewer(() => {});
  const { lifecycle, tasks, buses, viewers, observers, runFrames } = harness;
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  buses[0].dispatch('pagesinit', {});
  await lifecycle.settle();
  runFrames();

  const pdfViewer = viewers[0];
  const container = pdfViewer.options.container;
  const resize = observers.find((observer) => observer.targets.has(container));
  assert.ok(resize);
  let viewerElement: Host | null = null;
  visit(lifecycle.tree, (element) => {
    if (element.props?.className === 'pdfViewer') viewerElement = element.ref?.current ?? null;
  });
  assert.ok(viewerElement, 'the PDF.js surface must be mounted');

  const fitsBefore = pdfViewer.fitWidths.length;
  const updatesBefore = pdfViewer.updateCalls;
  const toolbar = childProps(lifecycle, 'PdfViewerToolbar');
  harness.body.classList.add('pq-resizing');
  container.clientWidth = 420;
  resize.callback();
  assert.equal(viewerElement.dataset.pdfResizePreview, 'fit');
  assert.equal(pdfViewer.fitWidths.length, fitsBefore);
  assert.equal(pdfViewer.updateCalls, updatesBefore);
  toolbar.onZoomPresetChange('page-fit');
  assert.equal(pdfViewer.fitWidths.length, fitsBefore);
  assert.equal(pdfViewer.updateCalls, updatesBefore);

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  await Promise.resolve();
  runFrames();
  assert.deepEqual(pdfViewer.fitWidths.slice(fitsBefore), [420], 'release applies the final fit exactly once');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'release updates the viewer exactly once');
  assert.equal(pdfViewer.scaleValue, 'page-fit');
  assert.equal(viewerElement.style.transform, '');
  assert.equal(viewerElement.dataset.pdfResizePreview, undefined);
});

test('pagesinit and a zoom preset requested during the same drag preserve the user zoom', async (t) => {
  const harness = await createViewer(() => {});
  const { lifecycle, tasks, buses, viewers, runFrames } = harness;
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  runFrames();

  const pdfViewer = viewers[0];
  const fitsBefore = pdfViewer.fitWidths.length;
  const updatesBefore = pdfViewer.updateCalls;
  const toolbar = childProps(lifecycle, 'PdfViewerToolbar');
  harness.body.classList.add('pq-resizing');
  buses[0].dispatch('pagesinit', {});
  toolbar.onZoomPresetChange('page-fit');
  assert.equal(pdfViewer.fitWidths.length, fitsBefore);
  assert.equal(pdfViewer.updateCalls, updatesBefore);

  harness.body.classList.remove('pq-resizing');
  harness.window.dispatchEvent({ type: 'pq-resize-end' });
  await lifecycle.settle();
  await Promise.resolve();
  runFrames();
  assert.equal(pdfViewer.scaleValue, 'page-fit', 'user zoom must win over deferred pagesinit');
  assert.equal(pdfViewer.fitWidths.length, fitsBefore + 1, 'combined release applies only the winning user zoom');
  assert.equal(pdfViewer.updateCalls, updatesBefore + 1, 'combined release updates the viewer exactly once');
});

test('initial comparison sync waits for pagesinit before consuming its token', async (t) => {
  const applied: number[] = [];
  const { lifecycle, tasks, buses, runFrames } = await createViewer(() => {}, {
    pageSyncSignal: { context: 'local:C:/fixture/paper-a.pdf', page: 2, token: 1 },
    onPageSyncApplied: (page: number) => applied.push(page),
  });
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 47);
  tasks[0].resolve(pdfDocument(47)); await lifecycle.settle(); runFrames(); await lifecycle.settle();
  assert.deepEqual(applied, [], 'page DOM and page count can exist before pagesinit');
  buses[0].dispatch('pagesinit', {}); await lifecycle.settle(); runFrames(); await lifecycle.settle();
  assert.deepEqual(applied, [2]);
  assert.equal(childProps(lifecycle, 'PdfViewerToolbar').currentPage, 2);
  buses[0].dispatch('pagerendered', {}); runFrames(); await lifecycle.settle();
  assert.equal(childProps(lifecycle, 'PdfViewerToolbar').currentPage, 2);
  assert.equal(tasks.length, 1);
});

test('a pending citation jump survives hiding the viewer before its animation frame', async (t) => {
  const { lifecycle, tasks, buses, viewers, runFrames } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 15);
  tasks[0].resolve(pdfDocument(15)); await lifecycle.settle();
  buses[0].dispatch('pagesinit', {}); await lifecycle.settle(); runFrames(); lifecycle.flush();
  const container = viewers[0].options.container;
  const highlight = { blockId: 'page-5-block', pageIndex: 4, bbox: [10, 10, 40, 40], bboxCoordinateSystem: 'normalized-1000' };
  lifecycle.render({ ...lifecycle.props, activeHighlight: highlight, highlightScrollSignal: 1 });
  lifecycle.commit(); lifecycle.flush();
  lifecycle.render({ ...lifecycle.props, active: false });
  lifecycle.commit(); lifecycle.flush(); runFrames(); lifecycle.flush();
  assert.equal(container.scrollTop, 0);
  lifecycle.render({ ...lifecycle.props, active: true });
  lifecycle.commit(); lifecycle.flush(); runFrames(); lifecycle.flush();
  assert.ok(container.scrollTop > 3000);
});

function pdfDocument(numPages: number) {
  return { numPages, cleanup() {}, destroyed: false, destroy() { this.destroyed = true; },
    getPage: async () => ({ getViewport: () => ({ width: 600, height: 800 }) }) };
}

function materializePages(lifecycle: Lifecycle, count: number) {
  for (const host of lifecycle.hosts.values()) {
    for (let number = 1; number <= count; number++) {
      const page = new Host(); page.overlay = new Host(); page.offsetTop = (number - 1) * 800;
      host.pages.set(number, page);
    }
  }
}

function childProps(lifecycle: Lifecycle, name: string) {
  let found: any;
  visit(lifecycle.tree, (element) => { if (element.type?.name === name) found = element.props; });
  assert.ok(found, `Expected ${name}`);
  return found;
}

// Connect the real stage, translated-pane hooks and both viewer load effects.
// PDF.js transport and DOM remain controlled; counts/errors travel through the
// production callbacks rather than being injected at the stage boundary.
async function createCompareComposition() {
  const { stage, leftProps } = await createReadingStage();
  const reports: any[] = [];
  stage.render({ ...stage.props, onPdfPageCountChange: (...args: any[]) => reports.push(args) });
  stage.commit(); stage.flush();
  const module = { exports: {} as any };
  const bundle = await translatedPaneBundlePromise;
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const pane = new Lifecycle(module.exports.default, childProps(stage, 'TranslatedPdfPane'));
  pane.flush();
  const left = await createViewer(() => {}, leftProps());
  const right = await createViewer(() => {}, childProps(pane, 'PdfViewer'));
  const settle = async () => {
    for (let pass = 0; pass < 4; pass++) {
      stage.flush();
      pane.render(childProps(stage, 'TranslatedPdfPane')); pane.commit(); pane.flush();
      left.lifecycle.render(leftProps()); left.lifecycle.commit(); await left.lifecycle.settle();
      right.lifecycle.render(childProps(pane, 'PdfViewer')); right.lifecycle.commit(); await right.lifecycle.settle();
    }
    pane.flush();
  };
  return { stage, pane, left, right, reports, settle,
    unmount() { left.lifecycle.unmount(); right.lifecycle.unmount(); pane.unmount(); stage.unmount(); } };
}

test('composed compare viewers retain 47/3 counts, original callback identity and independent failures', async (t) => {
  const comparison = await createCompareComposition();
  t.after(() => comparison.unmount());
  const { stage, pane, left, right, reports, settle } = comparison;
  left.tasks[0].resolve(pdfDocument(47));
  right.tasks[0].resolve(pdfDocument(3));
  await settle();
  left.buses[0].dispatch('pagerendered', {});
  right.buses[0].dispatch('pagerendered', {});
  await settle();
  assert.equal(left.lifecycle.pageCount, 47);
  assert.equal(right.lifecycle.pageCount, 3);
  assert.deepEqual(reports.at(-1), [47, { kind: 'local-path', path: 'C:/fixture/original.pdf' }, null]);
  let rightLabel = '';
  visit(pane.tree, (element) => { if (element.props.children === '第 1/3 页') rightLabel = element.props.children; });
  assert.equal(rightLabel, '第 1/3 页');
  for (let i = 0; i < 3; i++) {
    stage.render({ ...stage.props, leftPaneWidthRatio: 0.3 + i / 10,
      pdfSource: { kind: 'local-path', path: 'C:/fixture/translated.pdf' } });
    stage.commit(); await settle();
  }
  assert.equal(left.tasks.length, 1);
  assert.equal(right.tasks.length, 1);
  right.buses[0].dispatch('pagerendered', { error: new Error('translation render failed') });
  await settle();
  assert.equal(right.lifecycle.tree?.props['data-pdf-phase'], 'error');
  assert.equal(left.lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');
  assert.equal(reports.at(-1)[0], 47);
});

test('compare panes preview independently and each commits one final fit on release', async (t) => {
  const comparison = await createCompareComposition();
  t.after(() => comparison.unmount());
  const { left, right, settle } = comparison;
  materializePages(left.lifecycle, 47);
  materializePages(right.lifecycle, 3);
  left.tasks[0].resolve(pdfDocument(47));
  right.tasks[0].resolve(pdfDocument(3));
  await settle();
  left.buses[0].dispatch('pagesinit', {});
  right.buses[0].dispatch('pagesinit', {});
  await settle();
  left.runFrames();
  right.runFrames();
  await settle();

  const leftViewer = left.viewers[0];
  const rightViewer = right.viewers[0];
  const leftResize = left.observers.find((observer) => observer.targets.has(leftViewer.options.container));
  const rightResize = right.observers.find((observer) => observer.targets.has(rightViewer.options.container));
  assert.ok(leftResize && rightResize);
  let leftSurface: Host | null = null;
  let rightSurface: Host | null = null;
  visit(left.lifecycle.tree, (element) => {
    if (element.props?.className === 'pdfViewer') leftSurface = element.ref?.current ?? null;
  });
  visit(right.lifecycle.tree, (element) => {
    if (element.props?.className === 'pdfViewer') rightSurface = element.ref?.current ?? null;
  });
  assert.ok(leftSurface && rightSurface);

  const leftBefore = { fit: leftViewer.fitWidths.length, update: leftViewer.updateCalls };
  const rightBefore = { fit: rightViewer.fitWidths.length, update: rightViewer.updateCalls };
  left.body.classList.add('pq-resizing');
  right.body.classList.add('pq-resizing');
  leftViewer.options.container.clientWidth = 420;
  rightViewer.options.container.clientWidth = 380;
  leftResize.callback();
  rightResize.callback();
  assert.equal(leftViewer.updateCalls, leftBefore.update);
  assert.equal(rightViewer.updateCalls, rightBefore.update);
  assert.equal(leftViewer.fitWidths.length, leftBefore.fit);
  assert.equal(rightViewer.fitWidths.length, rightBefore.fit);
  assert.equal(leftSurface.dataset.pdfResizePreview, 'fit');
  assert.equal(rightSurface.dataset.pdfResizePreview, 'fit');

  left.body.classList.remove('pq-resizing');
  right.body.classList.remove('pq-resizing');
  left.window.dispatchEvent({ type: 'pq-resize-end' });
  right.window.dispatchEvent({ type: 'pq-resize-end' });
  left.runFrames();
  right.runFrames();
  // Frame 1 keeps independent CSS previews active until the 120ms debounce fires.
  assert.equal(leftViewer.updateCalls, leftBefore.update);
  assert.equal(rightViewer.updateCalls, rightBefore.update);
  assert.equal(leftSurface.dataset.pdfResizePreview, 'fit');
  assert.equal(rightSurface.dataset.pdfResizePreview, 'fit');

  left.runTimers(120);
  right.runTimers(120);
  left.runFrames();
  right.runFrames();

  assert.deepEqual(leftViewer.fitWidths.slice(leftBefore.fit), [420]);
  assert.deepEqual(rightViewer.fitWidths.slice(rightBefore.fit), [380]);
  assert.equal(leftViewer.updateCalls, leftBefore.update + 1);
  assert.equal(rightViewer.updateCalls, rightBefore.update + 1);
  assert.equal(leftSurface.style.transform, '');
  assert.equal(rightSurface.style.transform, '');
});

test('composed 47/3 viewers apply distant sync targets, clamp once and avoid feedback', async (t) => {
  const comparison = await createCompareComposition();
  t.after(() => comparison.unmount());
  const { stage, pane, left, right, settle } = comparison;
  materializePages(left.lifecycle, 47); materializePages(right.lifecycle, 3);
  left.tasks[0].resolve(pdfDocument(47)); right.tasks[0].resolve(pdfDocument(3));
  await settle();
  left.buses[0].dispatch('pagesinit', {}); right.buses[0].dispatch('pagesinit', {});
  await settle();
  left.buses[0].dispatch('pagechanging', { pageNumber: 47 }); await settle();
  left.runFrames(); right.runFrames(); await settle();
  const rightSignal = childProps(stage, 'TranslatedPdfPane').pageSyncSignal;
  assert.equal(rightSignal.page, 47);
  assert.equal(childProps(right.lifecycle, 'PdfViewerToolbar').currentPage, 3);
  assert.equal(childProps(left.lifecycle, 'PdfViewerToolbar').currentPage, 47);
  assert.equal(childProps(stage, 'PdfViewer').pageSyncSignal, null, 'clamped page 3 must not bounce back');
  let rightLabel = false;
  visit(pane.tree, (element) => { if (element.props.children === '第 3/3 页') rightLabel = true; });
  assert.equal(rightLabel, true);
  right.buses[0].dispatch('pagechanging', { pageNumber: 2 }); await settle();
  left.runFrames(); right.runFrames(); await settle();
  assert.equal(childProps(left.lifecycle, 'PdfViewerToolbar').currentPage, 2);
  assert.equal(childProps(stage, 'TranslatedPdfPane').pageSyncSignal.token, rightSignal.token);
  assert.equal(left.tasks.length, 1); assert.equal(right.tasks.length, 1);
});

test('composed compare original failure and missing translation preserve correct pane ownership', async (t) => {
  const comparison = await createCompareComposition();
  t.after(() => comparison.unmount());
  const { stage, pane, left, right, reports, settle } = comparison;
  left.tasks[0].reject(new Error('original missing'));
  right.tasks[0].resolve(pdfDocument(3));
  await settle();
  right.buses[0].dispatch('pagerendered', {}); await settle();
  assert.equal(left.lifecycle.tree?.props['data-pdf-phase'], 'error');
  assert.equal(right.lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');
  assert.equal(reports.at(-1)[0], 0);
  assert.equal(reports.at(-1)[1].path, 'C:/fixture/original.pdf');
  stage.render({ ...stage.props, currentDocument: { ...stage.props.currentDocument, translatedPdfPath: '' } });
  stage.commit(); stage.flush();
  pane.render(childProps(stage, 'TranslatedPdfPane')); pane.commit(); pane.flush();
  let message = false;
  let viewer = false;
  visit(pane.tree, (element) => {
    if (element.props.children === '尚未附加译版 PDF') message = true;
    if (element.type?.name === 'PdfViewer') viewer = true;
  });
  assert.equal(message, true);
  assert.equal(viewer, false);
  assert.equal(left.tasks.length, 1);
});

test('changing data identity cancels the old task and rejects its late document', async (t) => {
  const first = new Uint8Array([1, 2, 3]);
  const second = new Uint8Array([4, 5, 6]);
  const { lifecycle, tasks } = await createViewer(() => {}, { source: null, pdfData: first });
  t.after(() => lifecycle.unmount());
  lifecycle.render({ ...lifecycle.props, pdfData: second }); lifecycle.commit(); await lifecycle.settle();
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].destroyed, true);
  tasks[1].resolve(pdfDocument(3)); await lifecycle.settle();
  const stale = pdfDocument(47); tasks[0].resolve(stale); await lifecycle.settle();
  assert.equal(stale.destroyed, true);
  assert.equal(lifecycle.pageCount, 3);
});

test('translated pane shows its own page count and clears it immediately when the source changes', async (t) => {
  const module = { exports: {} as any };
  const bundle = await translatedPaneBundlePromise;
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const pageChanges: number[] = [];
  const pane = new Lifecycle(module.exports.default, {
    translatedPdfPath: 'C:/fixture/translation-a.pdf', fileName: 'translation-a.pdf',
    syncEnabled: true, onSyncEnabledChange() {}, onPageChange: (page: number) => pageChanges.push(page),
    active: true, smoothScroll: false, softPageShadow: false,
  });
  t.after(() => pane.unmount());
  const viewerProps = () => {
    let found: any;
    visit(pane.tree, (element) => { if (element.type?.name === 'PdfViewer') found = element.props; });
    assert.ok(found);
    return found;
  };
  const pageLabels = () => {
    const labels: string[] = [];
    visit(pane.tree, (element) => {
      if (typeof element.props.children === 'string' && /^第 \d+\/\d+ 页$/.test(element.props.children)) labels.push(element.props.children);
    });
    return labels;
  };
  pane.flush();
  assert.deepEqual(pageLabels(), []);
  viewerProps().onPageCountChange(3);
  viewerProps().onPageChange(2);
  pane.flush();
  assert.deepEqual(pageLabels(), ['第 2/3 页']);
  assert.deepEqual(pageChanges, [2]);
  pane.flush();
  pane.render({ ...pane.props, translatedPdfPath: 'C:/fixture/translation-b.pdf', fileName: 'translation-b.pdf' });
  assert.deepEqual(pageLabels(), [], 'a different source must not display the previous page count');
  pane.commit();
  viewerProps().onPageCountChange(47);
  pane.flush();
  assert.deepEqual(pageLabels(), ['第 1/47 页']);
});

test('reactivating the same loaded PDF reports its page count again without reloading', async (t) => {
  const counts: number[] = [];
  const { lifecycle, tasks } = await createViewer((count) => counts.push(count));
  t.after(() => lifecycle.unmount());
  tasks[0].resolve(pdfDocument(15));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 15);
  assert.deepEqual(counts, [0, 15]);
  assert.equal(tasks.length, 1, 'Reporting the loaded page count must not restart document loading');

  lifecycle.render({ ...lifecycle.props, active: false }); lifecycle.commit(); lifecycle.flush();
  const beforeReactivation = counts.length;
  lifecycle.render({ ...lifecycle.props, active: true }); lifecycle.commit(); lifecycle.flush();
  assert.deepEqual(counts.slice(beforeReactivation), [15]);
  assert.equal(lifecycle.pageCount, 15);
  assert.equal(tasks.length, 1);

  const replacementCounts: number[] = [];
  lifecycle.render({ ...lifecycle.props, onPageCountChange: (count: number) => replacementCounts.push(count) });
  lifecycle.commit(); lifecycle.flush();
  assert.deepEqual(replacementCounts, [15]);
  assert.equal(tasks.length, 1);
});

test('compare original source remains stable through parent renders during and after loading', async (t) => {
  const { stage, leftProps } = await createReadingStage();
  const { lifecycle, tasks } = await createViewer(() => {});
  t.after(() => { stage.unmount(); lifecycle.unmount(); });
  lifecycle.render({ ...lifecycle.props, ...leftProps() }); lifecycle.commit(); await lifecycle.settle();
  assert.equal(tasks.length, 2);
  const compareTask = tasks[1];
  for (let i = 0; i < 3; i++) {
    stage.render({ ...stage.props, pdfSource: { kind: 'local-path', path: 'C:/fixture/translated.pdf' } });
    stage.commit(); stage.flush();
    lifecycle.render({ ...lifecycle.props, ...leftProps() }); lifecycle.commit(); await lifecycle.settle();
  }
  assert.equal(tasks.length, 2);
  assert.equal(compareTask.destroyed, false);
  compareTask.resolve(pdfDocument(47));
  await lifecycle.settle();
  for (let i = 0; i < 3; i++) {
    stage.render({ ...stage.props, leftPaneWidthRatio: 0.4 + i / 20 });
    stage.commit(); stage.flush();
    lifecycle.render({ ...lifecycle.props, ...leftProps() }); lifecycle.commit(); await lifecycle.settle();
  }
  assert.equal(tasks.length, 2);
  assert.equal(lifecycle.pageCount, 47);
});

test('compare mode identifies an unavailable original instead of displaying the translation twice', async (t) => {
  const { stage } = await createReadingStage();
  t.after(() => stage.unmount());
  const reports: any[] = [];
  stage.render({ ...stage.props, originalPdfPath: '',
    onPdfPageCountChange: (...args: any[]) => reports.push(args) });
  stage.commit(); stage.flush();
  let viewerCount = 0;
  let message = false;
  let right: any;
  visit(stage.tree, (element) => {
    if (element.type?.name === 'PdfViewer') viewerCount++;
    if (element.props.role === 'status' && [element.props.children].flat().includes('原版 PDF 不可用')) message = true;
    if (element.type?.name === 'TranslatedPdfPane') right = element.props;
  });
  assert.equal(viewerCount, 0);
  assert.equal(message, true);
  assert.equal(right.pageSyncSignal, null);
  assert.deepEqual(reports.at(-1), [0, null, null]);

  stage.render({ ...stage.props, pdfSource: { kind: 'remote-url', url: 'https://example.test/original.pdf' } });
  stage.commit(); stage.flush();
  let remote: any;
  visit(stage.tree, (element) => { if (element.type?.name === 'PdfViewer') remote = element.props.source; });
  assert.deepEqual(remote, { kind: 'remote-url', url: 'https://example.test/original.pdf' });
});

test('compare original owns its filename, scroll and heatmap while translated pane carries no original overlays', async (t) => {
  const { stage, leftProps } = await createReadingStage();
  t.after(() => stage.unmount());
  const originalKey = 'local:C:/fixture/original.pdf';
  const position = { sourceKey: originalKey, page: 7, top: 100, left: 0, updatedAt: 1 };
  const heatmap = { sourceKey: originalKey, bins: [100], totalMs: 100, updatedAt: 1 };
  const positions: any[] = [];
  const heatmaps: any[] = [];
  stage.render({ ...stage.props, currentPdfName: 'translated.pdf', pdfScrollPosition: position,
    pdfReadingHeatmap: heatmap, onPdfScrollPositionChange: (value: any) => positions.push(value),
    onPdfReadingHeatmapChange: (value: any) => heatmaps.push(value) });
  stage.commit(); stage.flush();
  assert.equal(leftProps().currentPdfName, 'original.pdf');
  assert.equal(leftProps().scrollPosition, position);
  assert.equal(leftProps().readingHeatmap, heatmap);
  leftProps().onScrollPositionChange(position); leftProps().onReadingHeatmapChange(heatmap);
  assert.deepEqual(positions, [position]); assert.deepEqual(heatmaps, [heatmap]);
  const module = { exports: {} as any };
  const bundle = await translatedPaneBundlePromise;
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, module, module.exports);
  const pane = new Lifecycle(module.exports.default, childProps(stage, 'TranslatedPdfPane'));
  t.after(() => pane.unmount()); pane.flush();
  const right = childProps(pane, 'PdfViewer');
  assert.equal(right.enableReadingHeatmap, false);
  assert.deepEqual(right.annotations, []);
  assert.deepEqual(right.blocks, []);
  assert.equal(right.activeHighlight, null);
});

test('compare synchronization preserves independent page counts and suppresses clamped feedback', async (t) => {
  const { stage, leftProps } = await createReadingStage();
  t.after(() => stage.unmount());
  const rightProps = () => {
    let found: any;
    visit(stage.tree, (element) => { if (element.type?.name === 'TranslatedPdfPane') found = element.props; });
    assert.ok(found);
    return found;
  };
  const initial = rightProps().pageSyncSignal;
  rightProps().onPageSyncApplied(1, initial.token);
  leftProps().onPageChange(47); stage.flush();
  const rightSignal = rightProps().pageSyncSignal;
  assert.equal(rightSignal.page, 47);
  rightProps().onPageChange(3);
  rightProps().onPageSyncApplied(3, rightSignal.token); stage.flush();
  assert.equal(leftProps().pageSyncSignal, null);
  rightProps().onPageChange(2); stage.flush();
  const leftSignal = leftProps().pageSyncSignal;
  assert.equal(leftSignal.page, 2);
  leftProps().onPageChange(2);
  leftProps().onPageSyncApplied(2, leftSignal.token); stage.flush();
  assert.equal(rightProps().pageSyncSignal.token, rightSignal.token);
});

test('document readiness, page rendering, failure and manual retry are separate states', async (t) => {
  const errors: string[] = [];
  const { lifecycle, tasks, buses } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  lifecycle.render({ ...lifecycle.props, onDocumentErrorChange: (error: string) => errors.push(error) });
  lifecycle.commit(); lifecycle.flush();
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'loading-document');
  tasks[0].resolve(pdfDocument(47));
  await lifecycle.settle();
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'document-ready');
  buses[0].dispatch('pagerendered', {});
  lifecycle.flush();
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');

  buses[0].dispatch('pagerendered', { error: new Error('transport failed') });
  lifecycle.flush();
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'error');
  assert.equal(errors.at(-1), 'transport failed');
  let retry: (() => void) | undefined;
  visit(lifecycle.tree, (element) => {
    if (element.type === 'button' && element.props.children === '重试') retry = element.props.onClick;
  });
  assert.ok(retry, 'The error state offers manual retry');
  retry(); lifecycle.flush(); await lifecycle.settle();
  assert.equal(tasks.length, 2);
  assert.equal(lifecycle.pageCount, 0);
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'loading-document');
  tasks[1].resolve(pdfDocument(3));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 3);
  buses[1].dispatch('pagerendered', {}); lifecycle.flush();
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');
});

test('a failed compare pane does not clear the other pane and can retry independently', async (t) => {
  const left = await createViewer(() => {});
  const right = await createViewer(() => {});
  t.after(() => { left.lifecycle.unmount(); right.lifecycle.unmount(); });
  left.tasks[0].reject(new Error('original unavailable'));
  right.tasks[0].resolve(pdfDocument(3));
  await left.lifecycle.settle(); await right.lifecycle.settle();
  right.buses[0].dispatch('pagerendered', {}); right.lifecycle.flush();
  assert.equal(left.lifecycle.tree?.props['data-pdf-phase'], 'error');
  assert.equal(right.lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');
  assert.equal(right.lifecycle.pageCount, 3);
  let retry: (() => void) | undefined;
  visit(left.lifecycle.tree, (element) => {
    if (element.type === 'button' && element.props.children === '重试') retry = element.props.onClick;
  });
  assert.ok(retry);
  retry(); left.lifecycle.flush(); await left.lifecycle.settle();
  left.tasks[1].resolve(pdfDocument(47));
  await left.lifecycle.settle();
  left.buses[1].dispatch('pagerendered', {}); left.lifecycle.flush();
  assert.equal(left.lifecycle.pageCount, 47);
  assert.equal(right.lifecycle.pageCount, 3);
  assert.equal(right.tasks.length, 1);
});

test('a translated pane failure leaves the original pane rendered', async (t) => {
  const left = await createViewer(() => {});
  const right = await createViewer(() => {});
  t.after(() => { left.lifecycle.unmount(); right.lifecycle.unmount(); });
  left.tasks[0].resolve(pdfDocument(47));
  right.tasks[0].reject(new Error('translation unavailable'));
  await left.lifecycle.settle(); await right.lifecycle.settle();
  left.buses[0].dispatch('pagerendered', {}); left.lifecycle.flush();
  assert.equal(left.lifecycle.tree?.props['data-pdf-phase'], 'page-rendered');
  assert.equal(left.lifecycle.pageCount, 47);
  assert.equal(right.lifecycle.tree?.props['data-pdf-phase'], 'error');
  assert.equal(left.tasks.length, 1);
});

test('renaming the paper does not reload the PDF, while changing its path does', async (t) => {
  const { lifecycle, tasks } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  tasks[0].resolve(pdfDocument(15));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 15);

  // A library rename updates the display name only; pdfSource stays the same
  // state object. The load effect must not see a new signature/documentInit.
  const source = lifecycle.props.source;
  const counts: number[] = [];
  for (const currentPdfName of ['paper-a.pdf', 'Renamed Paper', 'A completely different display name']) {
    lifecycle.render({ ...lifecycle.props, source, currentPdfName });
    lifecycle.commit();
    lifecycle.flush();
    await lifecycle.settle();
    counts.push(lifecycle.pageCount);
  }

  assert.equal(tasks.length, 1, 'renaming the paper must not start a new PDF load');
  assert.deepEqual(counts, [15, 15, 15]);

  // A genuine source change still reloads.
  lifecycle.render({
    ...lifecycle.props,
    source: { kind: 'local-path', path: 'C:/fixture/paper-b.pdf' },
    currentPdfName: 'paper-b.pdf',
  });
  lifecycle.commit();
  await lifecycle.settle();
  assert.equal(tasks.length, 2, 'a different PDF path must reload the document');
});

test('local PDF source signatures depend only on the path, not the display name', () => {
  const source: PdfSource = { kind: 'local-path', path: 'C:/papers/paper-a.pdf' };

  assert.equal(
    getPdfSourceSignature(source, 'paper-a.pdf'),
    getPdfSourceSignature(source, 'Renamed paper title'),
    'title/display-name changes must not alter the local source signature',
  );
  assert.equal(getPdfSourceSignature(source, ''), 'local:C:/papers/paper-a.pdf');
  assert.notEqual(
    getPdfSourceSignature(source, 'paper-a.pdf'),
    getPdfSourceSignature({ kind: 'local-path', path: 'C:/papers/paper-b.pdf' }, 'paper-a.pdf'),
  );
});

test('in-memory PDF source signatures follow the bytes, not the display name', () => {
  const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

  const baseline = getPdfSourceSignature(null, 'paper-a.pdf', data);
  assert.match(baseline, /^data:8:[0-9a-f]{8}$/);
  assert.equal(
    getPdfSourceSignature(null, 'Renamed paper title', data),
    baseline,
    'renaming a data-backed PDF must not change its signature',
  );

  const sameLengthMiddleChanged = new Uint8Array(data);
  sameLengthMiddleChanged[4] = 42;
  assert.notEqual(
    getPdfSourceSignature(null, 'paper-a.pdf', sameLengthMiddleChanged),
    baseline,
    'same-length data with a different middle byte must produce a new signature',
  );

  const longer = new Uint8Array([...data, 9]);
  assert.notEqual(getPdfSourceSignature(null, '', longer), baseline);

  const local: PdfSource = { kind: 'local-path', path: 'C:/papers/paper-a.pdf' };
  assert.equal(
    getPdfSourceSignature(local, 'paper-a.pdf', data),
    'local:C:/papers/paper-a.pdf',
    'local-path signatures must keep the path-only semantics',
  );
  const remote: PdfSource = { kind: 'remote-url', url: 'https://example.test/paper-a.pdf' };
  assert.equal(getPdfSourceSignature(remote, 'paper-a.pdf', data), 'remote:https://example.test/paper-a.pdf');
  assert.equal(getPdfSourceSignature(null, 'paper-a.pdf'), 'paper-a.pdf', 'without pdfData the fallback still applies');
  assert.equal(getPdfSourceSignature(null, 'paper-a.pdf', null), 'paper-a.pdf');
});

test('renaming a data-backed PDF does not reload, while changed bytes do', async (t) => {
  const first = new Uint8Array(64).fill(7);
  const { lifecycle, tasks } = await createViewer(() => {}, { source: null, pdfData: first });
  t.after(() => lifecycle.unmount());
  tasks[0].resolve(pdfDocument(15));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 15);

  for (const currentPdfName of ['paper-a.pdf', 'Renamed Paper', '另一个显示名']) {
    lifecycle.render({ ...lifecycle.props, currentPdfName });
    lifecycle.commit();
    lifecycle.flush();
    await lifecycle.settle();
    assert.equal(lifecycle.pageCount, 15);
  }
  assert.equal(tasks.length, 1, 'renaming a data-backed PDF must not start a new PDF load');

  const middleChanged = new Uint8Array(first);
  middleChanged[32] = 8;
  lifecycle.render({ ...lifecycle.props, pdfData: middleChanged, currentPdfName: 'Renamed Paper' });
  lifecycle.commit();
  await lifecycle.settle();
  assert.equal(tasks.length, 2, 'same-length data with a changed middle byte must reload');
  assert.equal(tasks[1].init.data, middleChanged, 'the reload must carry the new bytes');
  assert.equal(lifecycle.pageCount, 0, 'the previous data-backed page count must not leak into the new bytes');
});

test('unmount cancels an in-flight task and releases a late document', async () => {
  const counts: number[] = [];
  const { lifecycle, tasks, attached } = await createViewer((count) => counts.push(count));
  lifecycle.unmount();
  assert.equal(tasks[0].destroyed, true);
  const lateDocument = pdfDocument(47);
  tasks[0].resolve(lateDocument);
  for (let pass = 0; pass < 5; pass++) await Promise.resolve();
  assert.equal(lateDocument.destroyed, true);
  assert.deepEqual(attached, []);
  assert.deepEqual(counts, [0]);
});

test('switching sources does not report the previous source error for the new source', async (t) => {
  const errors: string[] = [];
  const { lifecycle, tasks } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  lifecycle.render({ ...lifecycle.props, onDocumentErrorChange: (error: string) => errors.push(error) });
  lifecycle.commit(); lifecycle.flush();
  tasks[0].reject(new Error('first source failed'));
  await lifecycle.settle();
  assert.equal(errors.at(-1), 'first source failed');
  const nextErrors: string[] = [];
  lifecycle.render({ ...lifecycle.props, source: { kind: 'local-path', path: 'C:/fixture/next.pdf' },
    onDocumentErrorChange: (error: string) => nextErrors.push(error) });
  lifecycle.commit(); await lifecycle.settle();
  assert.ok(!nextErrors.includes('first source failed'));
  assert.equal(lifecycle.tree?.props['data-pdf-phase'], 'loading-document');
  tasks[1].resolve(pdfDocument(3));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 3);
});

test('changing the PDF source exposes zero pages before the new load and never reports the old count', async (t) => {
  const counts: number[] = [];
  const { lifecycle, tasks } = await createViewer((count) => counts.push(count));
  t.after(() => lifecycle.unmount());
  tasks[0].resolve(pdfDocument(15));
  await lifecycle.settle();

  const nextCounts: number[] = [];
  lifecycle.render({ ...lifecycle.props, source: { kind: 'local-path', path: 'C:/fixture/paper-b.pdf' },
    onPageCountChange: (count: number) => nextCounts.push(count) });
  assert.equal(lifecycle.pageCount, 0, 'Even the render before reset effects must not carry the previous PDF count');
  lifecycle.commit(); await lifecycle.settle();
  assert.deepEqual(nextCounts, [0]);
  assert.equal(tasks.length, 2);
  tasks[1].resolve(pdfDocument(7));
  await lifecycle.settle();
  assert.equal(lifecycle.pageCount, 7);
  assert.deepEqual(nextCounts, [0, 7]);
});

test('a cancelled old source resolving after the new source cannot replace its page count', async (t) => {
  const counts: number[] = [];
  const { lifecycle, tasks, attached } = await createViewer((count) => counts.push(count));
  t.after(() => lifecycle.unmount());
  lifecycle.render({ ...lifecycle.props, source: { kind: 'local-path', path: 'C:/fixture/paper-b.pdf' } });
  lifecycle.commit(); await lifecycle.settle();
  assert.equal(tasks[0].destroyed, true);
  assert.equal(tasks.length, 2);
  tasks[1].resolve(pdfDocument(7));
  await lifecycle.settle();

  const staleDocument = pdfDocument(15);
  tasks[0].resolve(staleDocument);
  await lifecycle.settle();
  assert.equal(staleDocument.destroyed, true);
  assert.equal(lifecycle.pageCount, 7);
  assert.deepEqual(counts, [0, 7]);
  assert.deepEqual(attached, [7]);
  assert.equal(tasks.length, 2);
});

test('a second citation page requested while hidden reaches the cached PDF when it becomes active', async (t) => {
  const { lifecycle, tasks, buses, viewers, runFrames } = await createViewer(() => {});
  t.after(() => lifecycle.unmount());
  materializePages(lifecycle, 15);
  tasks[0].resolve(pdfDocument(15));
  await lifecycle.settle();
  const highlight = (pageIndex: number) => ({ blockId: `page-${pageIndex + 1}-block`, pageIndex, bbox: [10, 10, 40, 40], bboxCoordinateSystem: 'normalized-1000' });
  const container = viewers[0].options.container;

  lifecycle.render({ ...lifecycle.props, activeHighlight: highlight(4), highlightScrollSignal: 1 });
  lifecycle.commit(); lifecycle.flush(); runFrames(); lifecycle.flush();
  assert.equal(container.scrollTop, 0);
  buses[0].dispatch('pagesinit', {}); await lifecycle.settle(); runFrames(); lifecycle.flush();
  assert.ok(container.scrollTop > 3000);
  const firstPosition = container.scrollTop;

  lifecycle.render({ ...lifecycle.props, active: false, activeHighlight: highlight(5), highlightScrollSignal: 2 });
  lifecycle.commit(); lifecycle.flush(); runFrames(); lifecycle.flush();
  assert.equal(container.scrollTop, firstPosition, 'A hidden viewer must retain the second highlight for activation');

  lifecycle.render({ ...lifecycle.props, active: true });
  lifecycle.commit(); lifecycle.flush(); runFrames(); lifecycle.flush();
  assert.ok(container.scrollTop > firstPosition);
  assert.equal(lifecycle.pageCount, 15);
  assert.equal(tasks.length, 1);
});

test('compare metadata refresh keeps both loading tasks and the explicitly selected right-hand attachment', async t => {
  const comparison = await createCompareComposition();
  t.after(() => comparison.unmount());
  const { stage, left, right, settle } = comparison;
  const path = 'C:/fixture/translated.pdf';
  const first = { path, attachmentId: 'first', role: 'Translated', name: 'first.pdf', language: 'und', variant: 'standard' };
  const second = { ...first, attachmentId: 'second', name: 'named_und.pdf' };
  const refresh = async (language: string | null) => {
    stage.render({ ...stage.props, currentDocument: { ...stage.props.currentDocument,
      translatedAttachmentId: first.attachmentId, pdfVariants: [first, { ...second, language }] } });
    stage.commit();
    await settle();
  };
  await refresh('und');
  childProps(stage, 'TranslatedPdfPane').onTranslatedPdfVariantChange('attachment:second');
  await settle();
  for (const [language, label] of [['pt-BR', 'pt-BR'], [null, '语言待确认']]) {
    await refresh(language);
    const props = childProps(stage, 'TranslatedPdfPane');
    assert.equal(props.attachmentId, 'second');
    assert.equal(props.fileName, second.name);
    assert.equal(props.variantLabel, `译版 · ${label} · 单栏译文`);
    assert.equal(left.tasks.length, 1);
    assert.equal(right.tasks.length, 1);
  }
});
