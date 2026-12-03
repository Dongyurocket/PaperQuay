import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadPdfBlockCrop() {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/pdf/pdfBlockCrop.ts'],
    format: 'esm',
    platform: 'node',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-browser-pdf-deps',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onResolve({ filter: /^react$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path.includes('?url')) {
              return { contents: 'export default "";', loader: 'js' };
            }
            if (args.path === 'react') {
              return {
                contents: 'export function useEffect() {} export function useState(v) { return [v, () => {}]; }',
                loader: 'js',
              };
            }
            return {
              contents: 'export function getDocument() { throw new Error("stub"); } export const GlobalWorkerOptions = {};',
              loader: 'js',
            };
          });
        },
      },
    ],
  });

  const code = bundle.outputFiles[0].text;
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  );
  return mod as typeof import('../src/features/pdf/pdfBlockCrop.ts');
}

test('computeDirectCropCanvasPlan uses higher scale for AI mode and aligns direct-render transform', async () => {
  const {
    computeDirectCropCanvasPlan,
    DEFAULT_AI_CROP_SCALE,
    DEFAULT_PREVIEW_CROP_SCALE,
  } = await loadPdfBlockCrop();

  const rect = { left: 61.2, top: 158.4, width: 244.8, height: 158.4 };
  const pageSize = { width: 612, height: 792 };

  const preview = computeDirectCropCanvasPlan(rect, pageSize, { mode: 'preview' });
  const ai = computeDirectCropCanvasPlan(rect, pageSize, { mode: 'ai' });

  assert.ok(preview);
  assert.ok(ai);
  assert.equal(preview.effectiveScale, DEFAULT_PREVIEW_CROP_SCALE);
  assert.equal(ai.effectiveScale, DEFAULT_AI_CROP_SCALE);
  assert.ok(ai.canvasWidth > preview.canvasWidth);
  assert.ok(ai.canvasHeight > preview.canvasHeight);
  assert.equal(ai.transform[0], 1);
  assert.equal(ai.transform[3], 1);
  assert.equal(ai.transform[4], -(ai.cropLeft * ai.effectiveScale));
  assert.equal(ai.transform[5], -(ai.cropTop * ai.effectiveScale));
});

test('computeDirectCropCanvasPlan caps canvas area to MAX_CROP_CANVAS_PIXELS for huge regions', async () => {
  const {
    computeDirectCropCanvasPlan,
    DEFAULT_AI_CROP_SCALE,
    MAX_CROP_CANVAS_PIXELS,
  } = await loadPdfBlockCrop();

  const huge = computeDirectCropCanvasPlan(
    { left: 0, top: 0, width: 1600, height: 2200 },
    { width: 1600, height: 2200 },
    { mode: 'ai' },
  );

  assert.ok(huge);
  assert.ok(huge.effectiveScale < DEFAULT_AI_CROP_SCALE);
  assert.ok(
    huge.canvasWidth * huge.canvasHeight <= MAX_CROP_CANVAS_PIXELS * 1.02,
    `canvas pixel count ${huge.canvasWidth * huge.canvasHeight} exceeded cap`,
  );
});
