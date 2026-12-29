// Deterministic local PDF fixture factories for Wave 2 lifecycle tests (Stages B / C / D).
// Generates all PDFs at runtime into a caller-supplied directory (zero committed binaries,
// zero external network, zero %APPDATA%/%TEMP% side effects).
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts, degrees } from 'pdf-lib';

/** @typedef {{ name: string; familyName: string; givenName: string }} FixtureAuthor */

/**
 * Canonical Adkins & Liebeck (1994) paper metadata used across Stage B/C/D fixtures.
 */
export const ADKINS_METADATA = Object.freeze({
  id: 'paper-adkins-1994',
  title: 'Design of Optimum Propellers',
  authors: Object.freeze(/** @type {FixtureAuthor[]} */ ([
    Object.freeze({ name: 'Charles N. Adkins', familyName: 'Adkins', givenName: 'Charles N.' }),
    Object.freeze({ name: 'Robert H. Liebeck', familyName: 'Liebeck', givenName: 'Robert H.' }),
  ])),
  year: 1994,
  volume: '10',
  issue: '5',
  pages: '676-682',
  doi: '10.2514/3.23779',
  journal: 'Journal of Propulsion and Power',
  language: 'en',
});

/**
 * Valid 1x1 opaque gray PNG (68 bytes) for pure-scan zero-text PDF fixtures.
 */
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC',
  'base64',
);

/**
 * Compute lowercase SHA-256 hex digest of a buffer.
 * @param {Uint8Array | Buffer} bytes
 * @returns {string}
 */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Encode a JS string as uppercase UTF-16BE hex (for PDF ToUnicode CMap bfchar entries).
 * @param {string} text
 * @returns {string}
 */
function encodeUtf16BeHex(text) {
  return Buffer.from(text, 'utf16le').swap16().toString('hex').toUpperCase();
}

/**
 * Split text into bounded chunks so every ToUnicode bfchar mapping stays well within
 * PDF 1.7 / PDF.js limits while preserving exact Unicode code points (including CJK & math).
 * @param {string} text
 * @param {number} [maxCodeUnits]
 * @returns {string[]}
 */
function splitUnicodeChunks(text, maxCodeUnits = 40) {
  /** @type {string[]} */
  const chunks = [];
  let current = '';
  for (const ch of Array.from(text)) {
    if (current.length + ch.length > maxCodeUnits) {
      chunks.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [' '];
}

/**
 * Draw arbitrary Unicode lines (CJK, math symbols, mixed scripts) onto a pdf-lib page
 * using a valid Type0 / CIDFontType0 / Identity-H font backed by a ToUnicode CMap stream.
 *
 * PDF.js extracts the exact Unicode text via the ToUnicode CMap without requiring any
 * external or embedded multi-megabyte CJK font file.
 *
 * @param {import('pdf-lib').PDFDocument} doc
 * @param {import('pdf-lib').PDFPage} page
 * @param {string[]} lines
 * @param {{ x?: number; y?: number; fontSize?: number; lineHeight?: number; fontAlias?: string }} [options]
 */
function drawUnicodeCidLines(doc, page, lines, options = {}) {
  const x = options.x ?? 54;
  const y = options.y ?? 740;
  const fontSize = options.fontSize ?? 11;
  const lineHeight = options.lineHeight ?? 18;
  const fontAlias = options.fontAlias ?? 'FUnicode';

  /** @type {Array<{ cidHex: string; utf16Hex: string }>} */
  const mappings = [];
  /** @type {string[][]} */
  const lineCidHexes = [];
  let nextCid = 1;

  for (const line of lines) {
    const pieces = splitUnicodeChunks(line, 36);
    /** @type {string[]} */
    const rowCids = [];
    for (const piece of pieces) {
      const cidHex = nextCid.toString(16).padStart(4, '0').toUpperCase();
      nextCid += 1;
      mappings.push({ cidHex, utf16Hex: encodeUtf16BeHex(piece) });
      rowCids.push(cidHex);
    }
    lineCidHexes.push(rowCids);
  }

  /** @type {string[]} */
  const bfcharBlocks = [];
  for (let i = 0; i < mappings.length; i += 80) {
    const slice = mappings.slice(i, i + 80);
    const body = slice.map((entry) => `<${entry.cidHex}> <${entry.utf16Hex}>`).join('\n');
    bfcharBlocks.push(`${slice.length} beginbfchar\n${body}\nendbfchar`);
  }

  const cmapText = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /PaperQuay-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0001> <FFFF>',
    'endcodespacerange',
    ...bfcharBlocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');

  const toUnicodeRef = doc.context.register(doc.context.stream(cmapText));
  const descriptorRef = doc.context.register(doc.context.obj({
    Type: 'FontDescriptor',
    FontName: 'PaperQuayCID',
    Flags: 4,
    FontBBox: [-25, -254, 1000, 880],
    ItalicAngle: 0,
    Ascent: 880,
    Descent: -120,
    CapHeight: 880,
    StemV: 80,
  }));
  const cidFontRef = doc.context.register(doc.context.obj({
    Type: 'Font',
    Subtype: 'CIDFontType0',
    BaseFont: 'PaperQuayCID',
    CIDSystemInfo: {
      Registry: PDFString.of('Adobe'),
      Ordering: PDFString.of('Identity'),
      Supplement: 0,
    },
    FontDescriptor: descriptorRef,
    DW: 500,
  }));
  const type0FontRef = doc.context.register(doc.context.obj({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: 'PaperQuayCID-Identity-H',
    Encoding: 'Identity-H',
    DescendantFonts: [cidFontRef],
    ToUnicode: toUnicodeRef,
  }));

  page.node.setFontDictionary(PDFName.of(fontAlias), type0FontRef);

  const ops = [
    'BT',
    `/${fontAlias} ${fontSize} Tf`,
    `${x} ${y} Td`,
  ];
  lineCidHexes.forEach((rowCids, index) => {
    if (index > 0) ops.push(`0 -${lineHeight} Td`);
    ops.push(`<${rowCids.join('')}> Tj`);
  });
  ops.push('ET');

  page.node.addContentStream(doc.context.register(doc.context.stream(`${ops.join('\n')}\n`)));
}

/**
 * Draw ASCII/WinAnsi lines onto a pdf-lib page with deterministic placement.
 * @param {import('pdf-lib').PDFPage} page
 * @param {import('pdf-lib').PDFFont} font
 * @param {string[]} lines
 * @param {{ x?: number; y?: number; size?: number; lineHeight?: number }} [options]
 */
function drawAsciiLines(page, font, lines, options = {}) {
  const x = options.x ?? 54;
  const startY = options.y ?? 760;
  const size = options.size ?? 11;
  const lineHeight = options.lineHeight ?? 18;
  lines.forEach((line, index) => {
    const y = startY - index * lineHeight;
    if (y < 36) return;
    page.drawText(line, { x, y, size, font });
  });
}

/**
 * Build a multi-page ASCII PDF with pdf-lib and optional metadata/page config.
 * @param {{
 *   title?: string;
 *   author?: string;
 *   producer?: string;
 *   pages: Array<{
 *     lines?: string[];
 *     unicodeLines?: string[];
 *     width?: number;
 *     height?: number;
 *     rotation?: number;
 *     cropBox?: [number, number, number, number];
 *     imageOnly?: boolean;
 *   }>;
 *   pageLabelNums?: Array<number | Record<string, any>>;
 * }} spec
 * @returns {Promise<Buffer>}
 */
async function renderPdfSpec(spec) {
  const doc = await PDFDocument.create();
  if (spec.title !== undefined) doc.setTitle(spec.title);
  if (spec.author !== undefined) doc.setAuthor(spec.author);
  if (spec.producer !== undefined) doc.setProducer(spec.producer);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  /** @type {import('pdf-lib').PDFImage | null} */
  let cachedPng = null;

  for (let i = 0; i < spec.pages.length; i += 1) {
    const pageSpec = spec.pages[i];
    const width = pageSpec.width ?? 612;
    const height = pageSpec.height ?? 792;
    const page = doc.addPage([width, height]);
    if (pageSpec.cropBox) {
      const [cx, cy, cw, ch] = pageSpec.cropBox;
      page.setCropBox(cx, cy, cw, ch);
    }
    if (typeof pageSpec.rotation === 'number' && pageSpec.rotation !== 0) {
      page.setRotation(degrees(pageSpec.rotation));
    }
    if (pageSpec.imageOnly) {
      if (!cachedPng) cachedPng = await doc.embedPng(TINY_PNG_BYTES);
      page.drawImage(cachedPng, { x: 72, y: 72, width: width - 144, height: height - 144 });
      continue;
    }
    const textStartX = pageSpec.cropBox ? pageSpec.cropBox[0] + 18 : 54;
    const textStartY = pageSpec.cropBox ? pageSpec.cropBox[1] + pageSpec.cropBox[3] - 32 : 760;
    if (Array.isArray(pageSpec.lines) && pageSpec.lines.length > 0) {
      drawAsciiLines(page, font, pageSpec.lines, { x: textStartX, y: textStartY });
    }
    if (Array.isArray(pageSpec.unicodeLines) && pageSpec.unicodeLines.length > 0) {
      const yOffset = Array.isArray(pageSpec.lines) && pageSpec.lines.length > 0
        ? Math.max(120, textStartY - pageSpec.lines.length * 18 - 12)
        : textStartY;
      drawUnicodeCidLines(doc, page, pageSpec.unicodeLines, {
        x: textStartX,
        y: yOffset,
        fontAlias: `FUni${i + 1}`,
      });
    }
  }

  if (Array.isArray(spec.pageLabelNums) && spec.pageLabelNums.length > 0) {
    doc.catalog.set(
      PDFName.of('PageLabels'),
      doc.context.obj({ Nums: spec.pageLabelNums }),
    );
  }

  return Buffer.from(await doc.save());
}

/**
 * Write a buffer to disk and return deterministic artifact metadata.
 * @param {string} directory
 * @param {string} fileName
 * @param {Buffer} bytes
 * @param {Record<string, any>} [extra]
 */
async function writeArtifact(directory, fileName, bytes, extra = {}) {
  await fs.mkdir(directory, { recursive: true });
  const filePath = path.join(directory, fileName);
  await fs.writeFile(filePath, bytes);
  return {
    path: filePath,
    fileName,
    byteLength: bytes.length,
    sha256: sha256Hex(bytes),
    ...extra,
  };
}

/**
 * Generate the 7 standard Adkins & Liebeck (1994) English pages.
 * @param {string} tokenPrefix
 * @returns {Array<{ lines: string[]; token: string }>}
 */
function buildAdkinsSevenPages(tokenPrefix) {
  const sections = [
    '1. Abstract and Nomenclature',
    '2. Vortex Lattice and Momentum Theory',
    '3. Betz Optimum Circulation Condition',
    '4. Iterative Radial Station Procedure',
    '5. Induced Velocity and Blade Drag',
    '6. Experimental Wind-Tunnel Validation',
    '7. Conclusions and References',
  ];
  return sections.map((section, idx) => {
    const pageNum = idx + 1;
    const journalPage = 676 + idx;
    const token = `${tokenPrefix}_P${pageNum}_TOKEN`;
    if (idx === 0) {
      return {
        token,
        lines: [
          ADKINS_METADATA.title,
          'Charles N. Adkins and Robert H. Liebeck',
          `${ADKINS_METADATA.journal}, Vol. ${ADKINS_METADATA.volume}, No. ${ADKINS_METADATA.issue}, ${ADKINS_METADATA.year}, pp. ${ADKINS_METADATA.pages}`,
          `DOI: ${ADKINS_METADATA.doi}`,
          'Abstract: A rigorous design method for optimum propellers is formulated using vortex theory.',
          `Section ${section} (Journal p. ${journalPage})`,
          `Fixture marker: ${token}`,
        ],
      };
    }
    const extraLines = idx === 6
      ? [
          'Conclusions: The iterative procedure reproduces minimum induced loss across operating states.',
          'References',
          '[1] Betz, A., Schraubenpropeller mit geringstem Energieverlust, 1919.',
          '[2] Goldstein, S., On the Vortex Theory of Screw Propellers, 1929.',
        ]
      : [
          `Body discussion for ${section}: radial circulation distribution minimizes induced drag.`,
          'Thrust coefficient and advance ratio remain consistent across blade element stations.',
        ];
    return {
      token,
      lines: [
        `${ADKINS_METADATA.title} - Adkins & Liebeck (${ADKINS_METADATA.year}) p. ${journalPage}`,
        section,
        ...extraLines,
        `Fixture marker: ${token}`,
      ],
    };
  });
}

/**
 * Stage B/C Core Trio (Adkins & Liebeck 1994, DOI 10.2514/3.23779, pp. 676-682):
 * - `original7p`: 7-page English original with unique tokens per page.
 * - `extraPage8p`: same 7 pages + page 8 next-article abstract & DOI 10.2514/3.23780.
 * - `bilingual29p`: 29-page CJK-Latin interleaved bilingual PDF via Type0/CID ToUnicode streams.
 *
 * @param {string} dir
 */
export async function createAdkinsLifecycleTrio(dir) {
  await fs.mkdir(dir, { recursive: true });

  // 1. 7-page English original
  const origPages = buildAdkinsSevenPages('ADKINS_ORIG7');
  const origBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    producer: 'PaperQuay Deterministic Fixture Builder',
    pages: origPages.map((p) => ({ lines: p.lines })),
  });
  const original7p = await writeArtifact(dir, 'adkins-1994-original-7p.pdf', origBytes, {
    pageCount: 7,
    doi: ADKINS_METADATA.doi,
    uniqueTokens: origPages.map((p) => p.token),
  });

  // 2. 8-page candidate with extra next-article page 8
  const extraPages = buildAdkinsSevenPages('ADKINS_EXTRA8');
  const extraNextToken = 'ADKINS_EXTRA8_NEXT_ARTICLE_P8_TOKEN';
  const extraBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    producer: 'PaperQuay Deterministic Fixture Builder',
    pages: [
      ...extraPages.map((p) => ({ lines: p.lines })),
      {
        lines: [
          'Thermal Boundary Layers in Supersonic Nozzles',
          'M. K. Patel and H. L. Chen',
          'Journal of Propulsion and Power, Vol. 10, No. 5, 1994, pp. 683-689',
          'DOI: 10.2514/3.23780',
          'Abstract: A second independent article begins on page 683 after Adkins and Liebeck.',
          `Fixture marker: ${extraNextToken}`,
        ],
      },
    ],
  });
  const extraPage8p = await writeArtifact(dir, 'adkins-1994-extra-page-8p.pdf', extraBytes, {
    pageCount: 8,
    doi: ADKINS_METADATA.doi,
    extraPageDoi: '10.2514/3.23780',
    uniqueTokens: [...extraPages.map((p) => p.token), extraNextToken],
  });

  // 3. 29-page CJK-Latin interleaved bilingual PDF (Type0/CID ToUnicode streams)
  const legacyToken = 'ADKINS_BILINGUAL29_LEGACY_TOKEN';
  /** @type {string[]} */
  const bilingualTokens = [legacyToken];
  /** @type {Array<{ lines?: string[]; unicodeLines?: string[] }>} */
  const bilingualPages = [];
  for (let i = 0; i < 29; i += 1) {
    const pageNum = i + 1;
    const token = `ADKINS_BILINGUAL29_P${pageNum}_TOKEN`;
    bilingualTokens.push(token);
    if (i === 0) {
      bilingualPages.push({
        lines: [
          ADKINS_METADATA.title,
          'Charles N. Adkins and Robert H. Liebeck',
          `${ADKINS_METADATA.journal}, Vol. ${ADKINS_METADATA.volume}, No. ${ADKINS_METADATA.issue}, ${ADKINS_METADATA.year}, pp. ${ADKINS_METADATA.pages}`,
          `DOI: ${ADKINS_METADATA.doi}`,
          `Bilingual reflow edition marker: ${legacyToken} ${token}`,
        ],
        unicodeLines: [
          '最佳螺旋桨设计方法与气动性能试验分析（中英双语对照重排版）',
          '摘要：本文基于涡流理论提出高效率螺旋桨径向环量分布优化迭代算法。',
          `双语旧版标识：${legacyToken}`,
        ],
      });
    } else if (i % 2 === 1) {
      bilingualPages.push({
        lines: [
          `Bilingual Chinese-English Section Page ${pageNum} of 29 - ${ADKINS_METADATA.title}`,
          `English parallel note for station ${pageNum}: vortex wake pitch alignment and induced velocity.`,
          `Marker: ${token}`,
        ],
        unicodeLines: [
          `第 ${pageNum} 页：最佳螺旋桨叶片径向环量分布与诱导阻力最小化推导。`,
          '在给定推力与转速条件下，贝茨最优条件保证尾涡面以刚性螺旋形式向后移动。',
          '通过迭代求解轴向与周向诱导因子，可在低雷诺数工况下显著提升推进效率。',
        ],
      });
    } else {
      bilingualPages.push({
        lines: [
          `Bilingual English Original Reflow Page ${pageNum} of 29 - Adkins & Liebeck (${ADKINS_METADATA.year})`,
          `Section excerpt ${pageNum}: Blade element momentum balance and Goldstein tip loss factor.`,
          `Legacy leakage probe: ${legacyToken} ${token}`,
        ],
        unicodeLines: [
          `对照译注（第 ${pageNum} 页）：叶素动量平衡与叶尖损失修正系数。`,
        ],
      });
    }
  }
  const bilingualBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    producer: 'PaperQuay Bilingual Fixture Builder',
    pages: bilingualPages,
  });
  const bilingual29p = await writeArtifact(dir, 'adkins-1994-bilingual-29p.pdf', bilingualBytes, {
    pageCount: 29,
    doi: ADKINS_METADATA.doi,
    legacyToken,
    uniqueTokens: bilingualTokens,
  });

  return {
    dir,
    metadata: ADKINS_METADATA,
    original7p,
    extraPage8p,
    bilingual29p,
  };
}

/**
 * Stage C · B8 Geometry & Complex Layout Fixtures:
 * - `rotated90`: `/Rotate 90` page
 * - `croppedBox`: custom `/MediaBox` + narrower `/CropBox`
 * - `pageLabels`: custom Roman / Arabic / prefixed `/PageLabels`
 * - `repeatedParagraph`: identical paragraph appearing multiple times on multiple pages
 * - `crossPageExcerpt`: excerpt spanning page 1 bottom -> page 2 top
 * - `formulaSymbols`: Unicode math symbols (`∫`, `∑`, `$E=mc^2$`) via Type0/CID ToUnicode
 * - `scannedImageOnly`: pure raster image PDF with zero text operators
 *
 * @param {string} dir
 */
export async function createB8LocatorFixtures(dir) {
  await fs.mkdir(dir, { recursive: true });

  // 1. /Rotate 90 page
  const rotatedBytes = await renderPdfSpec({
    title: 'B8 Rotated Page Fixture',
    pages: [
      {
        width: 612,
        height: 792,
        rotation: 90,
        lines: [
          'B8_ROTATED90_EXCERPT: Landscape rotated propeller performance table.',
          'Rotation angle is 90 degrees clockwise in page dictionary.',
        ],
      },
      {
        width: 612,
        height: 792,
        rotation: 0,
        lines: [
          'B8_ROTATED0_PAGE2: Standard upright portrait page for contrast.',
        ],
      },
    ],
  });
  const rotated90 = await writeArtifact(dir, 'b8-rotated-90.pdf', rotatedBytes, {
    pageCount: 2,
    expectedRotations: [90, 0],
    excerpt: 'B8_ROTATED90_EXCERPT: Landscape rotated propeller performance table.',
  });

  // 2. Custom /MediaBox + /CropBox
  const croppedBytes = await renderPdfSpec({
    title: 'B8 Cropped Box Fixture',
    pages: [
      {
        width: 612,
        height: 792,
        cropBox: [36, 48, 540, 696],
        lines: [
          'B8_CROPPED_EXCERPT: Trimmed journal page with non-zero CropBox origin.',
          'MediaBox is [0, 0, 612, 792] and CropBox is [36, 48, 576, 744].',
        ],
      },
      {
        width: 595,
        height: 842,
        lines: [
          'B8_CROPPED_PAGE2: Full A4 uncropped comparison page.',
        ],
      },
    ],
  });
  const croppedBox = await writeArtifact(dir, 'b8-cropped-box.pdf', croppedBytes, {
    pageCount: 2,
    expectedMediaBox: [0, 0, 612, 792],
    expectedCropBox: [36, 48, 576, 744],
    excerpt: 'B8_CROPPED_EXCERPT: Trimmed journal page with non-zero CropBox origin.',
  });

  // 3. Custom /PageLabels (i, ii, 1, 2, A-1)
  const pageLabelsBytes = await renderPdfSpec({
    title: 'B8 Custom PageLabels Fixture',
    pages: [
      { lines: ['Front matter page i: Preface and acknowledgments. B8_LABEL_I'] },
      { lines: ['Front matter page ii: Table of symbols. B8_LABEL_II'] },
      { lines: ['Main body page 1: Design of Optimum Propellers introduction. B8_LABEL_1'] },
      { lines: ['Main body page 2: Momentum equations and thrust. B8_LABEL_2'] },
      { lines: ['Appendix page A-1: Supplementary airfoil polar tables. B8_LABEL_A1'] },
    ],
    pageLabelNums: [
      0, { Type: PDFName.of('PageLabel'), S: PDFName.of('r') },
      2, { Type: PDFName.of('PageLabel'), S: PDFName.of('D'), St: 1 },
      4, { Type: PDFName.of('PageLabel'), S: PDFName.of('D'), P: PDFString.of('A-'), St: 1 },
    ],
  });
  const pageLabels = await writeArtifact(dir, 'b8-page-labels.pdf', pageLabelsBytes, {
    pageCount: 5,
    expectedLabels: ['i', 'ii', '1', '2', 'A-1'],
  });

  // 4. Repeated paragraph across multiple occurrences and multiple pages
  const repeatedText = 'Optimum circulation distribution minimizes induced drag under constant thrust.';
  const repeatedBytes = await renderPdfSpec({
    title: 'B8 Repeated Paragraph Fixture',
    pages: [
      {
        lines: [
          'Page 1 Header: First occurrence in Abstract.',
          repeatedText,
          'Intermediate unique sentence on page 1 separating duplicates.',
          repeatedText,
        ],
      },
      {
        lines: [
          'Page 2 Header: Repeated again in Theory section.',
          repeatedText,
          'Page 2 closing remark.',
        ],
      },
      {
        lines: [
          'Page 3 Header: Repeated twice in Conclusions.',
          repeatedText,
          'Additional conclusion commentary.',
          repeatedText,
        ],
      },
    ],
  });
  const repeatedParagraph = await writeArtifact(dir, 'b8-repeated-paragraph.pdf', repeatedBytes, {
    pageCount: 3,
    repeatedText,
    expectedOccurrencesByPage: [2, 1, 2],
    expectedTotalOccurrences: 5,
  });

  // 5. Cross-page excerpt
  const crossPageStart = 'The induced velocity ratio converges monotonically across';
  const crossPageEnd = 'all radial blade stations when Betz condition holds.';
  const crossPageBytes = await renderPdfSpec({
    title: 'B8 Cross-Page Excerpt Fixture',
    pages: [
      {
        lines: [
          'Page 1 opening paragraph describing vortex wake alignment.',
          'Near the bottom of page 1, the critical sentence begins:',
          crossPageStart,
        ],
      },
      {
        lines: [
          crossPageEnd,
          'Page 2 continues with numerical verification across advance ratios.',
        ],
      },
    ],
  });
  const crossPageExcerpt = await writeArtifact(dir, 'b8-cross-page-excerpt.pdf', crossPageBytes, {
    pageCount: 2,
    excerpt: `${crossPageStart} ${crossPageEnd}`,
    firstHalf: crossPageStart,
    secondHalf: crossPageEnd,
  });

  // 6. Formula symbols (∫, ∑, $E=mc^2$)
  const formulaLine = 'Energy and circulation integrals: \u222b \u0393(r) dr = \u2211 w_i \u03b3_i and $E=mc^2$.';
  const formulaBytes = await renderPdfSpec({
    title: 'B8 Formula Symbols Fixture',
    pages: [
      {
        lines: ['Formula verification page:'],
        unicodeLines: [
          formulaLine,
          'Inline symbolic check: \u222b_0^R dT = \u2211_{k=1}^N \u0394T_k, $E=mc^2$.',
        ],
      },
    ],
  });
  const formulaSymbols = await writeArtifact(dir, 'b8-formula-symbols.pdf', formulaBytes, {
    pageCount: 1,
    excerpt: formulaLine,
    requiredSymbols: ['\u222b', '\u2211', '$E=mc^2$'],
  });

  // 7. Pure image zero-text scanned page
  const scanBytes = await renderPdfSpec({
    title: 'B8 Pure Scan Fixture',
    pages: [
      { imageOnly: true },
      { imageOnly: true },
    ],
  });
  const scannedImageOnly = await writeArtifact(dir, 'b8-scanned-image-only.pdf', scanBytes, {
    pageCount: 2,
    expectedTextLength: 0,
  });

  return {
    dir,
    rotated90,
    croppedBox,
    pageLabels,
    repeatedParagraph,
    crossPageExcerpt,
    formulaSymbols,
    scannedImageOnly,
  };
}

/**
 * Expected classification matrix for the Stage D · B9 14-sample fixed corpus.
 * Status values strictly follow `pdfQuality.cjs` canonical English enum:
 * `'consistent' | 'translation' | 'mismatch' | 'page-anomaly' | 'duplicate' | 'insufficient'`.
 */
export const B9_CORPUS_EXPECTATIONS = Object.freeze({
  consistent_7p: Object.freeze({
    fileName: '01-consistent-7p.pdf',
    status: 'consistent',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  same_title_diff_doi: Object.freeze({
    fileName: '02-same-title-diff-doi.pdf',
    status: 'mismatch',
    reason: null,
    conflictFields: Object.freeze(['doi']),
    evidencePages: Object.freeze([1]),
  }),
  preprint_vs_published: Object.freeze({
    fileName: '03-preprint-vs-published.pdf',
    status: 'consistent',
    reason: null,
    versionSignal: 'Preprint',
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  missing_doi: Object.freeze({
    fileName: '04-missing-doi.pdf',
    status: 'consistent',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  references_doi_noise: Object.freeze({
    fileName: '05-references-doi-noise.pdf',
    status: 'consistent',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1, 7]),
  }),
  collected_issue: Object.freeze({
    fileName: '06-collected-issue.pdf',
    status: 'insufficient',
    reason: 'collection',
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  electronic_article_number: Object.freeze({
    fileName: '07-electronic-article-e1042.pdf',
    status: 'consistent',
    reason: null,
    articleNumber: 'e1042',
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  cover_and_supplement: Object.freeze({
    fileName: '08-cover-and-supplement.pdf',
    status: 'consistent',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1, 2, 9]),
  }),
  pure_scan: Object.freeze({
    fileName: '09-pure-scan.pdf',
    status: 'insufficient',
    reason: 'no-text',
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
  corrupt_truncated: Object.freeze({
    fileName: '10-corrupt-truncated.pdf',
    status: 'insufficient',
    reason: 'unreadable',
    corrupt: true,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([]),
  }),
  bilingual_29p: Object.freeze({
    fileName: '11-bilingual-29p.pdf',
    status: 'translation',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1, 2, 15, 29]),
  }),
  extra_page_8p: Object.freeze({
    fileName: '12-extra-page-8p.pdf',
    status: 'page-anomaly',
    reason: null,
    conflictFields: Object.freeze(['pages', 'other-doi']),
    evidencePages: Object.freeze([1, 8]),
  }),
  metadata_conflict: Object.freeze({
    fileName: '13-metadata-conflict.pdf',
    status: 'mismatch',
    reason: null,
    conflictFields: Object.freeze(['author', 'year', 'volume', 'issue']),
    evidencePages: Object.freeze([1]),
  }),
  duplicate_pair: Object.freeze({
    fileName: '14a-duplicate-primary.pdf',
    duplicateFileName: '14b-duplicate-copy.pdf',
    status: 'duplicate',
    reason: null,
    conflictFields: Object.freeze([]),
    evidencePages: Object.freeze([1]),
  }),
});

/**
 * Stage D · B9 14-Sample Fixed Quality Corpus + Expected Matrix.
 * Covers all 13 plan-mandated edge classes plus a duplicate SHA-256 hash pair.
 *
 * @param {string} dir
 */
export async function createB9QualityCorpus(dir) {
  await fs.mkdir(dir, { recursive: true });

  // 1. Consistent 7p
  const basePages = buildAdkinsSevenPages('B9_CONSISTENT');
  const consistentBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: basePages.map((p) => ({ lines: p.lines })),
  });
  const consistent_7p = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.consistent_7p.fileName, consistentBytes, {
    pageCount: 7,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.consistent_7p,
  });

  // 2. Same title, different DOI
  const diffDoiBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: basePages.map((p, idx) => ({
      lines: idx === 0
        ? [
            ADKINS_METADATA.title,
            'Charles N. Adkins and Robert H. Liebeck',
            'Journal of Propulsion and Power, Vol. 10, No. 5, 1994, pp. 676-682',
            'DOI: 10.9999/wrong-doi-collision',
            'Abstract: Same title but published under an incompatible DOI identifier.',
          ]
        : p.lines,
    })),
  });
  const same_title_diff_doi = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.same_title_diff_doi.fileName, diffDoiBytes, {
    pageCount: 7,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.same_title_diff_doi,
  });

  // 3. Preprint vs published
  const preprintBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: basePages.map((p, idx) => ({
      lines: idx === 0
        ? [
            'Preprint arXiv:2401.01234v1 - Author Accepted Manuscript',
            ...p.lines,
          ]
        : p.lines,
    })),
  });
  const preprint_vs_published = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.preprint_vs_published.fileName, preprintBytes, {
    pageCount: 7,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.preprint_vs_published,
  });

  // 4. Missing DOI
  const missingDoiBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: basePages.map((p, idx) => ({
      lines: idx === 0
        ? [
            ADKINS_METADATA.title,
            'Charles N. Adkins and Robert H. Liebeck',
            'Journal of Propulsion and Power, Vol. 10, No. 5, 1994, pp. 676-682',
            'Abstract: Archival scan OCR text without any printed DOI string.',
          ]
        : p.lines,
    })),
  });
  const missing_doi = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.missing_doi.fileName, missingDoiBytes, {
    pageCount: 7,
    paper: { ...ADKINS_METADATA, doi: '' },
    expected: B9_CORPUS_EXPECTATIONS.missing_doi,
  });

  // 5. References-section DOI noise
  const refNoiseBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: basePages.map((p, idx) => ({
      lines: idx === 6
        ? [
            'Conclusions and Discussion of Propeller Efficiency.',
            'References',
            '[1] Smith, J. (1988). Abstract of earlier wake model. DOI: 10.1111/ref-noise-1',
            '[2] Tanaka, K. (1991). Blade noise study. DOI: 10.1007/ref-noise-2',
          ]
        : p.lines,
    })),
  });
  const references_doi_noise = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.references_doi_noise.fileName, refNoiseBytes, {
    pageCount: 7,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.references_doi_noise,
  });

  // 6. Collected issue (合订本)
  const issuePages = Array.from({ length: 12 }, (_, idx) => {
    if (idx === 0) {
      return {
        lines: [
          'Entire Issue',
          'Table of Contents - Journal of Propulsion and Power Vol. 10 No. 5 (1994)',
          '1. Propulsion Overview ........ p. 650  DOI: 10.2514/3.23775',
          '2. Design of Optimum Propellers ........ p. 676  DOI: 10.2514/3.23779',
          '3. Supersonic Nozzles ........ p. 683  DOI: 10.2514/3.23780',
        ],
        unicodeLines: ['合订本：本期目录包含多篇独立期刊论文'],
      };
    }
    return {
      lines: [`Collected Issue Page ${idx + 1}: Journal Vol. 10 No. 5 compilation.`],
    };
  });
  const collectedIssueBytes = await renderPdfSpec({
    title: 'Journal of Propulsion and Power Vol. 10 No. 5 Full Issue',
    pages: issuePages,
  });
  const collected_issue = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.collected_issue.fileName, collectedIssueBytes, {
    pageCount: 12,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.collected_issue,
  });

  // 7. Electronic article number (e1042)
  const eArticlePages = Array.from({ length: 9 }, (_, idx) => ({
    lines: idx === 0
      ? [
          ADKINS_METADATA.title,
          'Charles N. Adkins and Robert H. Liebeck',
          'Journal of Propulsion and Power, Vol. 10, No. 5, 1994, Article e1042',
          `DOI: ${ADKINS_METADATA.doi}`,
          'Abstract: Electronic article number e1042 replaces traditional start-end page span.',
        ]
      : [`Article e1042 - page ${idx + 1} of 9: Vortex lattice derivation and validation.`],
  }));
  const eArticleBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: eArticlePages,
  });
  const electronic_article_number = await writeArtifact(
    dir,
    B9_CORPUS_EXPECTATIONS.electronic_article_number.fileName,
    eArticleBytes,
    {
      pageCount: 9,
      paper: { ...ADKINS_METADATA, pages: 'e1042' },
      expected: B9_CORPUS_EXPECTATIONS.electronic_article_number,
    },
  );

  // 8. Cover page + 7-page article + supplement page (9 pages total, counted = 7)
  const coverSuppBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Charles N. Adkins, Robert H. Liebeck',
    pages: [
      {
        lines: [
          'Cover Page',
          'Downloaded from AIAA Aerospace Research Central on 2026-12-29.',
          'Institutional archival wrapper sheet.',
        ],
      },
      ...basePages.map((p) => ({ lines: p.lines })),
      {
        lines: [
          'Supplementary Material',
          'Table S1: Additional radial chord and twist distributions for Adkins & Liebeck (1994).',
        ],
      },
    ],
  });
  const cover_and_supplement = await writeArtifact(
    dir,
    B9_CORPUS_EXPECTATIONS.cover_and_supplement.fileName,
    coverSuppBytes,
    {
      pageCount: 9,
      paper: { ...ADKINS_METADATA },
      expected: B9_CORPUS_EXPECTATIONS.cover_and_supplement,
    },
  );

  // 9. Pure scan (zero text)
  const pureScanBytes = await renderPdfSpec({
    title: '',
    pages: [{ imageOnly: true }, { imageOnly: true }],
  });
  const pure_scan = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.pure_scan.fileName, pureScanBytes, {
    pageCount: 2,
    paper: { ...ADKINS_METADATA, doi: '' },
    expected: B9_CORPUS_EXPECTATIONS.pure_scan,
  });

  // 10. Corrupt / truncated bytes
  const corruptBytes = Buffer.from('%PDF-bad\n1 0 obj\n<< /Type /Catalog\n%%truncated', 'latin1');
  const corrupt_truncated = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.corrupt_truncated.fileName, corruptBytes, {
    pageCount: 0,
    corrupt: true,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.corrupt_truncated,
  });

  // 11 & 12. Reuse canonical 29p bilingual and 8p extra-page builders
  const trioTemp = await createAdkinsLifecycleTrio(path.join(dir, '_trio_tmp'));
  const bilingualBytes = await fs.readFile(trioTemp.bilingual29p.path);
  const extra8Bytes = await fs.readFile(trioTemp.extraPage8p.path);
  await fs.rm(path.join(dir, '_trio_tmp'), { recursive: true, force: true });

  const bilingual_29p = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.bilingual_29p.fileName, bilingualBytes, {
    pageCount: 29,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.bilingual_29p,
  });

  const extra_page_8p = await writeArtifact(dir, B9_CORPUS_EXPECTATIONS.extra_page_8p.fileName, extra8Bytes, {
    pageCount: 8,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.extra_page_8p,
  });

  // 13. Author / year / volume / issue metadata conflict
  const conflictBytes = await renderPdfSpec({
    title: ADKINS_METADATA.title,
    author: 'Jane Doe, John Smith',
    pages: basePages.map((p, idx) => ({
      lines: idx === 0
        ? [
            ADKINS_METADATA.title,
            'Jane Doe and John Smith',
            'Journal of Aerospace Engineering, Vol. 22, No. 9, 1999, pp. 676-682',
            'Abstract: Different authors, publication year, volume, and issue under a colliding title.',
          ]
        : p.lines,
    })),
  });
  const metadata_conflict = await writeArtifact(
    dir,
    B9_CORPUS_EXPECTATIONS.metadata_conflict.fileName,
    conflictBytes,
    {
      pageCount: 7,
      paper: { ...ADKINS_METADATA, doi: '' },
      expected: B9_CORPUS_EXPECTATIONS.metadata_conflict,
    },
  );

  // 14. Duplicate SHA-256 hash pair
  const duplicatePrimary = await writeArtifact(
    dir,
    B9_CORPUS_EXPECTATIONS.duplicate_pair.fileName,
    consistentBytes,
    { pageCount: 7 },
  );
  const duplicateCopy = await writeArtifact(
    dir,
    B9_CORPUS_EXPECTATIONS.duplicate_pair.duplicateFileName,
    consistentBytes,
    { pageCount: 7 },
  );
  const duplicate_pair = {
    primary: duplicatePrimary,
    copy: duplicateCopy,
    sha256: duplicatePrimary.sha256,
    paper: { ...ADKINS_METADATA },
    expected: B9_CORPUS_EXPECTATIONS.duplicate_pair,
  };

  return {
    dir,
    basePaper: ADKINS_METADATA,
    expectations: B9_CORPUS_EXPECTATIONS,
    samples: {
      consistent_7p,
      same_title_diff_doi,
      preprint_vs_published,
      missing_doi,
      references_doi_noise,
      collected_issue,
      electronic_article_number,
      cover_and_supplement,
      pure_scan,
      corrupt_truncated,
      bilingual_29p,
      extra_page_8p,
      metadata_conflict,
      duplicate_pair,
    },
  };
}
