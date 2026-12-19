import assert from 'node:assert/strict';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';

import type { PositionedMineruBlock } from '../src/types/reader';

test.after(stopEsbuild);

type StubGetDocument = (init: unknown) => {
  promise: Promise<unknown>;
  destroy?: () => Promise<void>;
};

const globalScope = globalThis as typeof globalThis & {
  __paperquayTestGetDocument?: StubGetDocument;
};

let loadCounter = 0;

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
              contents: `
                export function getDocument(init) {
                  if (typeof globalThis.__paperquayTestGetDocument === 'function') {
                    return globalThis.__paperquayTestGetDocument(init);
                  }
                  throw new Error("stub");
                }
                export const GlobalWorkerOptions = {};
              `,
              loader: 'js',
            };
          });
        },
      },
    ],
  });

  loadCounter += 1;
  const code = `${bundle.outputFiles[0].text}\n// load-instance-${loadCounter}`;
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

test('resolveAiCropScaleForBlockType distinguishes high-detail blocks from plain text blocks', async () => {
  const {
    resolveAiCropScaleForBlockType,
    DEFAULT_AI_CROP_SCALE,
    DEFAULT_AI_TEXT_CROP_SCALE,
  } = await loadPdfBlockCrop();

  assert.equal(DEFAULT_AI_CROP_SCALE, 2.75);
  assert.equal(DEFAULT_AI_TEXT_CROP_SCALE, 2.0);

  for (const highDetailType of [
    'equation',
    'interline_equation',
    'formula',
    ' Formula_Block ',
    'table',
    'image',
    'figure',
    'caption',
    'table_caption',
    '',
    '   ',
    undefined,
  ]) {
    assert.equal(
      resolveAiCropScaleForBlockType(highDetailType),
      DEFAULT_AI_CROP_SCALE,
      `expected 2.75 for ${String(highDetailType)}`,
    );
  }

  for (const textType of ['paragraph', 'text', 'title', 'heading', 'list', ' Paragraph ']) {
    assert.equal(
      resolveAiCropScaleForBlockType(textType),
      DEFAULT_AI_TEXT_CROP_SCALE,
      `expected 2.0 for ${textType}`,
    );
  }
});

test('computeDirectCropCanvasPlan respects scaleByBlockType while preserving default AI scale', async () => {
  const {
    computeDirectCropCanvasPlan,
    DEFAULT_AI_CROP_SCALE,
    DEFAULT_AI_TEXT_CROP_SCALE,
  } = await loadPdfBlockCrop();

  const rect = { left: 40, top: 80, width: 220, height: 120 };
  const pageSize = { width: 612, height: 792 };

  const defaultAi = computeDirectCropCanvasPlan(rect, pageSize, { mode: 'ai' });
  const paragraphWithoutFlag = computeDirectCropCanvasPlan(rect, pageSize, {
    mode: 'ai',
    blockType: 'paragraph',
  });
  const paragraphAdaptive = computeDirectCropCanvasPlan(rect, pageSize, {
    mode: 'ai',
    scaleByBlockType: true,
    blockType: 'paragraph',
  });
  const equationAdaptive = computeDirectCropCanvasPlan(rect, pageSize, {
    mode: 'ai',
    scaleByBlockType: true,
    blockType: 'equation',
  });
  const explicitScale = computeDirectCropCanvasPlan(rect, pageSize, {
    mode: 'ai',
    scaleByBlockType: true,
    blockType: 'paragraph',
    scale: 3.0,
  });

  assert.ok(defaultAi);
  assert.ok(paragraphWithoutFlag);
  assert.ok(paragraphAdaptive);
  assert.ok(equationAdaptive);
  assert.ok(explicitScale);

  assert.equal(defaultAi.effectiveScale, DEFAULT_AI_CROP_SCALE);
  assert.equal(paragraphWithoutFlag.effectiveScale, DEFAULT_AI_CROP_SCALE);
  assert.equal(paragraphAdaptive.effectiveScale, DEFAULT_AI_TEXT_CROP_SCALE);
  assert.equal(equationAdaptive.effectiveScale, DEFAULT_AI_CROP_SCALE);
  assert.equal(explicitScale.effectiveScale, 3.0);
});

test('encodeCropCanvasDataUrl handles webp/jpeg fallbacks and normalizes quality', async () => {
  const {
    encodeCropCanvasDataUrl,
    DEFAULT_AI_CROP_QUALITY,
  } = await loadPdfBlockCrop();

  assert.equal(DEFAULT_AI_CROP_QUALITY, 0.9);

  // 1. Native WebP supported
  const webpCalls: Array<[string | undefined, number | undefined]> = [];
  const webpCanvas = {
    toDataURL(type?: string, quality?: number) {
      webpCalls.push([type, quality]);
      return `data:${type ?? 'image/png'};base64,WEBP_OK`;
    },
  };
  assert.equal(
    encodeCropCanvasDataUrl(webpCanvas, 'webp', 0.85),
    'data:image/webp;base64,WEBP_OK',
  );
  assert.deepEqual(webpCalls, [['image/webp', 0.85]]);

  // 2. WebP silently degrades to PNG -> falls back to JPEG
  const jpegFallbackCalls: Array<[string | undefined, number | undefined]> = [];
  const jpegFallbackCanvas = {
    toDataURL(type?: string, quality?: number) {
      jpegFallbackCalls.push([type, quality]);
      if (type === 'image/webp') {
        return 'data:image/png;base64,SILENT_PNG';
      }
      if (type === 'image/jpeg') {
        return 'data:image/jpeg;base64,JPEG_OK';
      }
      return 'data:image/png;base64,PNG_FALLBACK';
    },
  };
  assert.equal(
    encodeCropCanvasDataUrl(jpegFallbackCanvas, 'webp', Number.NaN),
    'data:image/jpeg;base64,JPEG_OK',
  );
  assert.deepEqual(jpegFallbackCalls, [
    ['image/webp', DEFAULT_AI_CROP_QUALITY],
    ['image/jpeg', DEFAULT_AI_CROP_QUALITY],
  ]);

  // 3. Neither WebP nor JPEG supported -> falls back to PNG
  const pngFallbackCalls: Array<[string | undefined, number | undefined]> = [];
  const pngFallbackCanvas = {
    toDataURL(type?: string, quality?: number) {
      pngFallbackCalls.push([type, quality]);
      return 'data:image/png;base64,PNG_ONLY';
    },
  };
  assert.equal(
    encodeCropCanvasDataUrl(pngFallbackCanvas, 'webp', 0),
    'data:image/png;base64,PNG_ONLY',
  );
  assert.deepEqual(pngFallbackCalls, [
    ['image/webp', DEFAULT_AI_CROP_QUALITY],
    ['image/jpeg', DEFAULT_AI_CROP_QUALITY],
    ['image/png', undefined],
  ]);

  // 4. Direct JPEG fallback to PNG when unsupported, and direct PNG mode
  const jpegDirectCalls: Array<[string | undefined, number | undefined]> = [];
  const jpegUnsupportedCanvas = {
    toDataURL(type?: string, quality?: number) {
      jpegDirectCalls.push([type, quality]);
      return 'data:image/png;base64,PNG_DIRECT';
    },
  };
  assert.equal(
    encodeCropCanvasDataUrl(jpegUnsupportedCanvas, 'jpeg', 1.5),
    'data:image/png;base64,PNG_DIRECT',
  );
  assert.deepEqual(jpegDirectCalls, [
    ['image/jpeg', DEFAULT_AI_CROP_QUALITY],
    ['image/png', undefined],
  ]);

  const pngDirectCalls: Array<[string | undefined, number | undefined]> = [];
  const pngDirectCanvas = {
    toDataURL(type?: string, quality?: number) {
      pngDirectCalls.push([type, quality]);
      return 'data:image/png;base64,PNG_EXACT';
    },
  };
  assert.equal(encodeCropCanvasDataUrl(pngDirectCanvas, 'png', 0.5), 'data:image/png;base64,PNG_EXACT');
  assert.deepEqual(pngDirectCalls, [['image/png', undefined]]);
});

test('getPdfPageBlockCropDataUrls reuses one getPage/cleanup per page, honors cache, isolates formats and errors', async () => {
  const {
    getPdfPageBlockCropDataUrls,
    getPdfBlockCropDataUrl,
    clearPdfBlockCropCache,
    DEFAULT_AI_CROP_SCALE,
    DEFAULT_AI_TEXT_CROP_SCALE,
  } = await loadPdfBlockCrop();

  let getDocumentCount = 0;
  let getPageCount = 0;
  let cleanupCount = 0;
  let renderCount = 0;
  let shouldFailRenderCall: number | null = null;
  const requestedViewportScales: number[] = [];

  interface FakeCanvasRecord {
    width: number;
    height: number;
    toDataURLCalls: Array<[string | undefined, number | undefined]>;
  }
  const createdCanvases: FakeCanvasRecord[] = [];

  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalGetDocument = globalScope.__paperquayTestGetDocument;
  const originalConsoleError = console.error;

  const makeBlock = (
    blockId: string,
    type: PositionedMineruBlock['type'],
    pageIndex: number,
    bbox?: [number, number, number, number],
  ): PositionedMineruBlock => ({
    blockId,
    pageIndex,
    blockIndex: 0,
    type,
    content: blockId,
    bbox,
    bboxCoordinateSystem: 'normalized-1000',
  });

  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement(tagName: string) {
          assert.equal(tagName, 'canvas');
          const record: FakeCanvasRecord = {
            width: 0,
            height: 0,
            toDataURLCalls: [],
          };
          createdCanvases.push(record);

          return {
            get width() {
              return record.width;
            },
            set width(v: number) {
              record.width = v;
            },
            get height() {
              return record.height;
            },
            set height(v: number) {
              record.height = v;
            },
            getContext() {
              return {
                fillStyle: '',
                fillRect() {},
              };
            },
            toDataURL(mimeType?: string, quality?: number) {
              record.toDataURLCalls.push([mimeType, quality]);
              const type = mimeType ?? 'image/png';
              return `data:${type};base64,w${record.width}h${record.height}q${quality ?? 1}`;
            },
          };
        },
      },
    });

    globalScope.__paperquayTestGetDocument = () => {
      getDocumentCount += 1;
      return {
        promise: Promise.resolve({
          numPages: 3,
          async getPage(pageNumber: number) {
            getPageCount += 1;
            assert.equal(pageNumber, 1);
            return {
              getViewport({ scale }: { scale: number }) {
                if (scale !== 1.0) {
                  requestedViewportScales.push(scale);
                }
                return { width: 612 * scale, height: 792 * scale };
              },
              render() {
                renderCount += 1;
                const callIndex = renderCount;
                return {
                  promise:
                    shouldFailRenderCall === callIndex
                      ? Promise.reject(new Error('simulated block render failure'))
                      : Promise.resolve(),
                };
              },
              cleanup() {
                cleanupCount += 1;
              },
            };
          },
          cleanup() {},
          destroy() {},
        }),
        destroy: async () => {},
      };
    };

    const source = { kind: 'local-path' as const, path: 'C:/docs/sample.pdf' };
    const blocks: PositionedMineruBlock[] = [
      makeBlock('b-para', 'paragraph', 0, [50, 100, 450, 220]),
      makeBlock('b-eq', 'equation', 0, [50, 250, 450, 350]),
      makeBlock('b-table', 'table', 0, [50, 400, 500, 620]),
      makeBlock('b-other-page', 'paragraph', 1, [50, 100, 450, 220]),
      makeBlock('b-invalid', 'paragraph', 0, undefined),
    ];

    // First call: 3 valid blocks on page 0 -> exactly 1 getPage + 1 cleanup
    const pngMap = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      scaleByBlockType: true,
      format: 'png',
    });

    assert.equal(pngMap.size, 3);
    assert.ok(pngMap.get('b-para')?.startsWith('data:image/png;base64,'));
    assert.ok(pngMap.get('b-eq')?.startsWith('data:image/png;base64,'));
    assert.ok(pngMap.get('b-table')?.startsWith('data:image/png;base64,'));
    assert.equal(pngMap.has('b-other-page'), false);
    assert.equal(pngMap.has('b-invalid'), false);
    assert.equal(getDocumentCount, 1);
    assert.equal(getPageCount, 1);
    assert.equal(cleanupCount, 1);
    assert.equal(renderCount, 3);
    assert.deepEqual(requestedViewportScales, [
      DEFAULT_AI_TEXT_CROP_SCALE,
      DEFAULT_AI_CROP_SCALE,
      DEFAULT_AI_CROP_SCALE,
    ]);
    for (const canvas of createdCanvases) {
      assert.equal(canvas.width, 0);
      assert.equal(canvas.height, 0);
    }

    // Second call with identical options: full cache hit -> 0 extra getPage/cleanup/render
    const cachedMap = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      scaleByBlockType: true,
      format: 'png',
    });
    assert.equal(cachedMap.size, 3);
    assert.equal(cachedMap.get('b-para'), pngMap.get('b-para'));
    assert.equal(cachedMap.get('b-eq'), pngMap.get('b-eq'));
    assert.equal(cachedMap.get('b-table'), pngMap.get('b-table'));
    assert.equal(getPageCount, 1);
    assert.equal(cleanupCount, 1);
    assert.equal(renderCount, 3);

    // Single-block lookup with same options also shares cache (auto-filling block.type)
    const singleCached = await getPdfBlockCropDataUrl(source, blocks[0], {
      mode: 'ai',
      scaleByBlockType: true,
      format: 'png',
    });
    assert.equal(singleCached, pngMap.get('b-para'));
    assert.equal(getPageCount, 1);

    // Different format ('webp' vs 'png') must NOT collide in cache
    const webpMap = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      scaleByBlockType: true,
      format: 'webp',
      quality: 0.85,
    });
    assert.equal(webpMap.size, 3);
    assert.ok(webpMap.get('b-para')?.startsWith('data:image/webp;base64,'));
    assert.ok(webpMap.get('b-eq')?.startsWith('data:image/webp;base64,'));
    assert.ok(webpMap.get('b-table')?.startsWith('data:image/webp;base64,'));
    assert.notEqual(webpMap.get('b-para'), pngMap.get('b-para'));
    assert.equal(getPageCount, 2);
    assert.equal(cleanupCount, 2);
    assert.equal(renderCount, 6);

    // Per-block failure isolation: failing block 2 must not break blocks 1 & 3
    clearPdfBlockCropCache();
    const loggedErrors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };
    shouldFailRenderCall = renderCount + 2;

    const partialMap = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      scaleByBlockType: true,
      format: 'webp',
    });
    assert.equal(partialMap.size, 2);
    assert.equal(partialMap.has('b-para'), true);
    assert.equal(partialMap.has('b-eq'), false);
    assert.equal(partialMap.has('b-table'), true);
    assert.equal(loggedErrors.length, 1);
    assert.equal(getPageCount, 3);
    assert.equal(cleanupCount, 3);
    for (const canvas of createdCanvases) {
      assert.equal(canvas.width, 0);
      assert.equal(canvas.height, 0);
    }
  } finally {
    console.error = originalConsoleError;
    clearPdfBlockCropCache();
    globalScope.__paperquayTestGetDocument = originalGetDocument;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});
