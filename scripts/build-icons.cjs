'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIZE = 512;
const ALL_SIZES = [...ICO_SIZES, PNG_SIZE];

/**
 * Strip `data-icon-detail="fine"` elements for tiny raster frames (<= 24px)
 * so 16x16 and 24x24 taskbar/titlebar icons remain crisp and unmuddy.
 *
 * @param {string} svgMarkup
 * @returns {string}
 */
function simplifySvgForSmallSizes(svgMarkup) {
  return svgMarkup.replace(
    /<(?:rect|path|line|circle|g)\b[^>]*\bdata-icon-detail="fine"[^>]*\/>/g,
    '',
  );
}

/**
 * Pack PNG buffers into a Windows multi-frame PNG-in-ICO binary buffer.
 *
 * @param {Array<{ size: number, png: Buffer }>} frames
 * @returns {Buffer}
 */
function packIco(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('packIco requires at least one PNG frame');
  }

  const headerSize = 6;
  const entrySize = 16;
  const dirSize = headerSize + frames.length * entrySize;
  const totalBytes = dirSize + frames.reduce((sum, frame) => sum + frame.png.length, 0);
  const output = Buffer.alloc(totalBytes);

  // ICONDIR
  output.writeUInt16LE(0, 0); // reserved
  output.writeUInt16LE(1, 2); // type = 1 (ICO)
  output.writeUInt16LE(frames.length, 4);

  let offset = dirSize;
  for (let index = 0; index < frames.length; index += 1) {
    const { size, png } = frames[index];
    const dim = size >= 256 ? 0 : size;
    const entryOffset = headerSize + index * entrySize;

    output.writeUInt8(dim, entryOffset); // width (0 encodes 256)
    output.writeUInt8(dim, entryOffset + 1); // height (0 encodes 256)
    output.writeUInt8(0, entryOffset + 2); // colorCount
    output.writeUInt8(0, entryOffset + 3); // reserved
    output.writeUInt16LE(1, entryOffset + 4); // planes
    output.writeUInt16LE(32, entryOffset + 6); // bitCount
    output.writeUInt32LE(png.length, entryOffset + 8); // bytesInRes
    output.writeUInt32LE(offset, entryOffset + 12); // imageOffset

    png.copy(output, offset);
    offset += png.length;
  }

  return output;
}

/**
 * Inspect PNG header dimensions.
 *
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number }}
 */
function readPngDimensions(buffer) {
  const pngSig = '89504e470d0a1a0a';
  if (buffer.length < 24 || buffer.subarray(0, 8).toString('hex') !== pngSig) {
    throw new Error('Invalid PNG buffer signature');
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

/**
 * Fast native SVG rasterizer using node-canvas (librsvg + cairo) with
 * progressive 4x supersampled downscaling for sharp anti-aliased frames.
 */
async function renderWithNodeCanvas(svgPath, stagingDir) {
  const { createCanvas, loadImage } = require('canvas');
  const fullSvg = fs.readFileSync(svgPath, 'utf8');
  const smallSvg = simplifySvgForSmallSizes(fullSvg);
  const fullImg = await loadImage(Buffer.from(fullSvg, 'utf8'));
  const smallImg = await loadImage(Buffer.from(smallSvg, 'utf8'));

  const downscale = (source, target) => {
    const next = createCanvas(target, target);
    const ctx = next.getContext('2d');
    ctx.quality = 'best';
    ctx.patternQuality = 'best';
    ctx.antialias = 'subpixel';
    ctx.drawImage(source, 0, 0, target, target);
    return next;
  };

  for (const size of ALL_SIZES) {
    const img = size <= 24 ? smallImg : fullImg;
    const startSize = Math.min(1024, Math.max(size * 4, size));
    let current = createCanvas(startSize, startSize);
    const ctx = current.getContext('2d');
    ctx.quality = 'best';
    ctx.patternQuality = 'best';
    ctx.antialias = 'subpixel';
    ctx.drawImage(img, 0, 0, startSize, startSize);

    while (current.width > size * 2) {
      const nextDim = Math.max(size, Math.round(current.width / 2));
      current = downscale(current, nextDim);
    }
    if (current.width !== size) {
      current = downscale(current, size);
    }

    const pngBuffer = current.toBuffer('image/png');
    fs.writeFileSync(path.join(stagingDir, `icon-${size}.png`), pngBuffer);
  }
}

/**
 * Fallback Electron Chromium Skia renderer when node-canvas is unavailable.
 */
async function runElectronRenderer(svgPath, stagingDir) {
  const { app, BrowserWindow } = require('electron');

  app.disableHardwareAcceleration();
  await app.whenReady();

  const fullSvg = fs.readFileSync(svgPath, 'utf8');
  const smallSvg = simplifySvgForSmallSizes(fullSvg);
  const fullSvgDataUrl = `data:image/svg+xml;base64,${Buffer.from(fullSvg, 'utf8').toString('base64')}`;
  const smallSvgDataUrl = `data:image/svg+xml;base64,${Buffer.from(smallSvg, 'utf8').toString('base64')}`;

  const win = new BrowserWindow({
    width: 64,
    height: 64,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let exitCode = 0;
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body></body></html>'));

    const payload = JSON.stringify({
      sizes: ALL_SIZES,
      fullSvgDataUrl,
      smallSvgDataUrl,
    });

    const rendered = await win.webContents.executeJavaScript(`
      (async () => {
        const { sizes, fullSvgDataUrl, smallSvgDataUrl } = ${payload};

        async function loadSvgImage(src) {
          const img = new Image();
          img.decoding = 'sync';
          await new Promise((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error('SVG data URL load failed'));
            img.src = src;
          });
          return img;
        }

        function downscaleStep(sourceCanvas, targetWidth, targetHeight) {
          const next = document.createElement('canvas');
          next.width = targetWidth;
          next.height = targetHeight;
          const ctx = next.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.clearRect(0, 0, targetWidth, targetHeight);
          ctx.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
          return next;
        }

        const fullImg = await loadSvgImage(fullSvgDataUrl);
        const smallImg = await loadSvgImage(smallSvgDataUrl);
        const results = {};

        for (const size of sizes) {
          const img = size <= 24 ? smallImg : fullImg;
          const startSize = Math.min(1024, Math.max(size * 4, size));
          let current = document.createElement('canvas');
          current.width = startSize;
          current.height = startSize;
          const ctx = current.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.clearRect(0, 0, startSize, startSize);
          ctx.drawImage(img, 0, 0, startSize, startSize);

          while (current.width > size * 2) {
            const nextDim = Math.max(size, Math.round(current.width / 2));
            current = downscaleStep(current, nextDim, nextDim);
          }
          if (current.width !== size) {
            current = downscaleStep(current, size, size);
          }

          const dataUrl = current.toDataURL('image/png');
          results[String(size)] = dataUrl.slice('data:image/png;base64,'.length);
        }

        return results;
      })();
    `);

    for (const size of ALL_SIZES) {
      const b64 = rendered[String(size)];
      if (typeof b64 !== 'string' || !b64) {
        throw new Error(`Missing rendered PNG for size ${size}`);
      }
      const pngBuffer = Buffer.from(b64, 'base64');
      const dims = readPngDimensions(pngBuffer);
      if (dims.width !== size || dims.height !== size) {
        throw new Error(`Expected ${size}x${size} PNG, got ${dims.width}x${dims.height}`);
      }
      fs.writeFileSync(path.join(stagingDir, `icon-${size}.png`), pngBuffer);
    }
  } catch (error) {
    console.error('[icons:build] Electron render error:', error);
    exitCode = 1;
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
    app.exit(exitCode);
  }
}

/**
 * Main CLI orchestration: rasterizes public/icon.svg into multi-resolution PNGs,
 * writes public/icon.png (512x512) and packs public/icon.ico (16..256).
 */
async function buildIcons({
  rootDir = path.resolve(__dirname, '..'),
  svgPath = path.join(rootDir, 'public', 'icon.svg'),
  outPngPath = path.join(rootDir, 'public', 'icon.png'),
  outIcoPath = path.join(rootDir, 'public', 'icon.ico'),
} = {}) {
  if (!fs.existsSync(svgPath)) {
    throw new Error(`Source SVG not found: ${svgPath}`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paperquay-icons-'));
  const userDataDir = path.join(tempRoot, 'profile');
  const stagingDir = path.join(tempRoot, 'frames');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    let renderer = 'canvas';
    try {
      await renderWithNodeCanvas(svgPath, stagingDir);
    } catch (canvasError) {
      let electronBinary = null;
      try {
        electronBinary = require('electron');
      } catch {
        electronBinary = null;
      }

      if (typeof electronBinary !== 'string' || !fs.existsSync(electronBinary)) {
        throw new Error(
          `SVG rasterization failed (canvas: ${canvasError?.message || canvasError}; Electron binary unavailable)`,
        );
      }

      const childEnv = { ...process.env };
      delete childEnv.ELECTRON_RUN_AS_NODE;

      const result = spawnSync(
        electronBinary,
        [
          __filename,
          '--electron-render',
          svgPath,
          stagingDir,
          `--user-data-dir=${userDataDir}`,
          '--disable-gpu',
          '--no-sandbox',
        ],
        {
          env: childEnv,
          stdio: 'inherit',
          windowsHide: true,
          timeout: 30_000,
        },
      );

      if (result.error || result.status !== 0) {
        const reason = result.error ? result.error.message : `exit status ${result.status}`;
        throw new Error(`Electron icon renderer failed: ${reason}`);
      }
      renderer = 'electron';
    }

    const png512 = fs.readFileSync(path.join(stagingDir, `icon-${PNG_SIZE}.png`));
    const dims512 = readPngDimensions(png512);
    if (dims512.width !== PNG_SIZE || dims512.height !== PNG_SIZE) {
      throw new Error(`Expected ${PNG_SIZE}x${PNG_SIZE} PNG, got ${dims512.width}x${dims512.height}`);
    }

    const icoFrames = ICO_SIZES.map((size) => {
      const png = fs.readFileSync(path.join(stagingDir, `icon-${size}.png`));
      const dims = readPngDimensions(png);
      if (dims.width !== size || dims.height !== size) {
        throw new Error(`Expected ${size}x${size} frame, got ${dims.width}x${dims.height}`);
      }
      return { size, png };
    });

    const icoBuffer = packIco(icoFrames);
    fs.writeFileSync(outPngPath, png512);
    fs.writeFileSync(outIcoPath, icoBuffer);

    console.log(
      `[icons:build] renderer=${renderer} `
      + `${path.relative(rootDir, outPngPath)} (${PNG_SIZE}x${PNG_SIZE}, ${png512.length} bytes), `
      + `${path.relative(rootDir, outIcoPath)} (${ICO_SIZES.join('/')}px, ${icoBuffer.length} bytes)`,
    );

    return {
      renderer,
      pngPath: outPngPath,
      pngBytes: png512.length,
      icoPath: outIcoPath,
      icoBytes: icoBuffer.length,
      icoSizes: ICO_SIZES.slice(),
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const renderFlagIndex = process.argv.indexOf('--electron-render');
  if (renderFlagIndex !== -1) {
    const svgPath = process.argv[renderFlagIndex + 1];
    const stagingDir = process.argv[renderFlagIndex + 2];
    runElectronRenderer(svgPath, stagingDir);
  } else {
    buildIcons().catch((error) => {
      console.error('[icons:build] Failed:', error?.message || error);
      process.exitCode = 1;
    });
  }
}

module.exports = {
  ALL_SIZES,
  ICO_SIZES,
  PNG_SIZE,
  buildIcons,
  packIco,
  readPngDimensions,
  simplifySvgForSmallSizes,
};
