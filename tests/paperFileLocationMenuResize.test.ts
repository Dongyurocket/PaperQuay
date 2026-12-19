import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of ['window', 'document', 'navigator', 'Event', 'CustomEvent', 'localStorage']) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const MOCKS: Record<string, string> = {
  paperFileLocations: `
    export const resolvePaperFileLocationsOnDisk = () => globalThis.__pendingFileLocations;
  `,
  desktop: `
    export const localPathsExist = async () => [true];
    export const revealLocalPath = async () => ({ ok: true });
  `,
  clipboard: 'export const copyTextToClipboard = async () => true;',
  toast: 'export const toast = () => {};',
  lucide: `
    export const Copy = () => null;
    export const FileText = () => null;
    export const Languages = () => null;
    export const FileType = () => null;
  `,
};

test('file-location probing defers its state update until pane resizing ends', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { usePaperFileLocationMenu } from './src/features/literature/usePaperFileLocationMenu.tsx';

        export function Probe({ onLabel }) {
          const entries = usePaperFileLocationMenu({
            paper: globalThis.__fileLocationPaper,
            storageDir: '/storage',
            mineruCacheDir: '',
            autoLoadSiblingJson: false,
            l: (_zh, en) => en,
          });
          const label = entries.find((entry) => entry.id === 'reveal-pdf')?.label ?? '';
          onLabel(label);
          return createElement('div', { 'data-label': label }, label);
        }
      `,
      resolveDir: process.cwd(),
      sourcefile: 'file-location-probe.tsx',
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'file-location-mocks',
      setup(builder) {
        builder.onResolve({ filter: /\/paperFileLocations$/ }, () => ({
          path: 'paperFileLocations',
          namespace: 'mock',
        }));
        builder.onResolve({ filter: /\/services\/desktop$/ }, () => ({
          path: 'desktop',
          namespace: 'mock',
        }));
        builder.onResolve({ filter: /\/utils\/clipboard$/ }, () => ({
          path: 'clipboard',
          namespace: 'mock',
        }));
        builder.onResolve({ filter: /\/ui\/toast$/ }, () => ({
          path: 'toast',
          namespace: 'mock',
        }));
        builder.onResolve({ filter: /^lucide-react$/ }, () => ({
          path: 'lucide',
          namespace: 'mock',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => ({
          contents: MOCKS[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  const Probe = compiled.exports.Probe as (props: { onLabel: (label: string) => void }) => unknown;

  let resolveLocations!: (locations: unknown[]) => void;
  const locationsPromise = new Promise<unknown[]>((resolve) => {
    resolveLocations = resolve;
  });
  (globalThis as Record<string, unknown>).__pendingFileLocations = locationsPromise;
  (globalThis as Record<string, unknown>).__fileLocationPaper = {
    id: 'paper-location-resize',
    title: 'Location fixture',
    attachments: [],
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  const labels: string[] = [];
  const onLabel = (label: string) => {
    labels.push(label);
  };

  try {
    await act(async () => {
      root.render(React.createElement(Probe, { onLabel }));
    });
    assert.match(labels.at(-1) ?? '', /checking/i);
    const rendersBeforeResolve = labels.length;

    dom.window.document.body.classList.add('pq-resizing');
    await act(async () => {
      resolveLocations([{
        id: 'pdf',
        kind: 'pdf',
        language: null,
        path: '/storage/paper-location-resize.pdf',
      }]);
      await locationsPromise;
    });
    assert.match(labels.at(-1) ?? '', /checking/i);
    assert.equal(labels.length, rendersBeforeResolve, 'resolved probe must not render during resize');

    await act(async () => {
      dom.window.document.body.classList.remove('pq-resizing');
      dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    });
    assert.doesNotMatch(labels.at(-1) ?? '', /checking|not found/i);
    assert.equal(labels.length, rendersBeforeResolve + 1, 'probe flushes exactly once after release');
  } finally {
    dom.window.document.body.classList.remove('pq-resizing');
    delete (globalThis as Record<string, unknown>).__pendingFileLocations;
    delete (globalThis as Record<string, unknown>).__fileLocationPaper;
    await act(async () => root.unmount());
    container.remove();
  }
});
