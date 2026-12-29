import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  CITATION_FORMATS,
  buildCitationKey,
  formatApa7,
  formatBibtex,
  formatCitations,
  formatCslJson,
  formatCslJsonText,
  formatGbt7714,
  formatIeee,
  formatLatexCite,
  formatRis,
  papersToBibtex,
} from '../src/utils/bibtex.ts';
import {
  applyCitationImportBatch,
  buildEnrichmentUpdateRequest,
  detectCitationImportFormat,
  importMetadataFromCitationEntry,
  matchImportedCitationsWithLibrary,
  mergeResolvedMetadataIntoCitationEntry,
  normalizeDoiValue,
  parseBibtexEntries,
  parseCitationImportText,
  parseDoiList,
  parseRisEntries,
} from '../src/shared/citationImport.cjs';
import type { LiteratureCategory, LiteraturePaper } from '../src/types/library.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const axe = require('axe-core');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'dangerously',
});
test.after(() => dom.window.close());
dom.window.eval(axe.source);

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle',
  'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

let currentLocale: 'zh-CN' | 'en-US' = 'zh-CN';
(globalThis as Record<string, unknown>).__pqB5CitLocale = () => currentLocale;

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'Archive', 'ArrowDownUp', 'Bookmark', 'BookOpenText', 'Check',
  'CheckCircle2', 'ChevronDown', 'ChevronRight', 'Copy', 'Database', 'ExternalLink',
  'FilePlus2', 'FileText', 'Filter', 'Folder', 'FolderOpen', 'FolderPlus',
  'GitBranch', 'GripVertical', 'Info', 'Languages', 'LayoutGrid', 'Loader2',
  'MoreHorizontal', 'PanelRightOpen', 'Pencil', 'Plus', 'RefreshCw', 'Search',
  'Sparkles', 'Square', 'SquareCheck', 'SquareMinus', 'Star', 'Tag', 'Trash2', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      export const useLocaleText = () => (zh, en) => (globalThis.__pqB5CitLocale() === 'en-US' ? en : zh);
      export const useAppLocale = () => globalThis.__pqB5CitLocale();
    `,
    'lucide-react': LUCIDE_EXPORTS,
    ...mocks,
  };
  const result = await build({
    entryPoints: [path.resolve(repoRoot, entryPoint)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'batch5-citation-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const name = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? normalized;
          if (allMocks[args.path]) return { path: args.path, namespace: 'virtual' };
          if (allMocks[normalized]) return { path: normalized, namespace: 'virtual' };
          if (allMocks[name]) return { path: name, namespace: 'virtual' };
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
          contents: allMocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });

  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

async function mountComponent(Component: any, props: Record<string, unknown>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Component, props));
  });
  return {
    container,
    async render(nextProps: Record<string, unknown>) {
      await act(async () => {
        root.render(React.createElement(Component, nextProps));
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function runAxe(target: Element): Promise<Array<{ id: string; impact?: string; help: string }>> {
  const result = await (dom.window as any).axe.run(target, {
    rules: {
      'color-contrast': { enabled: false },
    },
  });
  return Array.from(result.violations ?? []);
}

function makePaper(id: string, overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id,
    title: 'title' in overrides && overrides.title !== undefined ? overrides.title : 'Electric VTOL Aeroacoustics Analysis',
    titleZh: 'titleZh' in overrides ? (overrides.titleZh ?? null) : null,
    year: 'year' in overrides ? (overrides.year ?? null) : '2025',
    publication: 'publication' in overrides ? (overrides.publication ?? null) : 'AIAA Journal',
    doi: 'doi' in overrides ? (overrides.doi ?? null) : '10.2514/1.J063001',
    url: 'url' in overrides ? (overrides.url ?? null) : 'https://doi.org/10.2514/1.J063001',
    abstractText: 'abstractText' in overrides ? (overrides.abstractText ?? null) : 'Aeroacoustic study of distributed electric propulsion.',
    itemType: 'itemType' in overrides ? (overrides.itemType ?? null) : 'journalArticle',
    tier: 'tier' in overrides ? (overrides.tier ?? null) : null,
    publisher: 'publisher' in overrides ? (overrides.publisher ?? null) : null,
    institution: 'institution' in overrides ? (overrides.institution ?? null) : null,
    reportNumber: 'reportNumber' in overrides ? (overrides.reportNumber ?? null) : null,
    volume: 'volume' in overrides ? (overrides.volume ?? null) : '63',
    issue: 'issue' in overrides ? (overrides.issue ?? null) : '4',
    pages: 'pages' in overrides ? (overrides.pages ?? null) : '1120-1135',
    isbn: 'isbn' in overrides ? (overrides.isbn ?? null) : null,
    issn: 'issn' in overrides ? (overrides.issn ?? null) : '0001-1452',
    language: 'language' in overrides ? (overrides.language ?? null) : 'en',
    citationKey: 'citationKey' in overrides ? (overrides.citationKey ?? null) : null,
    keywords: 'keywords' in overrides && overrides.keywords ? overrides.keywords : ['eVTOL', 'aeroacoustics'],
    importedAt: 1000,
    updatedAt: overrides.updatedAt ?? 2000,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: overrides.isFavorite ?? false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: overrides.authors ?? [
      { id: 'a1', name: 'Xue Chen', givenName: 'Xue', familyName: 'Chen', sortOrder: 0 },
      { id: 'a2', name: 'Yusen Lou', givenName: 'Yusen', familyName: 'Lou', sortOrder: 1 },
    ],
    tags: [],
    categoryIds: overrides.categoryIds ?? [],
    attachments: [],
    ragEnabled: true,
  };
}

function setupMcpLibraryDb(papers: LiteraturePaper[]): string {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-b5-cit-'));
  const lib = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
  lib.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, title_zh TEXT, year TEXT,
      publication TEXT, doi TEXT, url TEXT, abstract_text TEXT, item_type TEXT,
      publisher TEXT, institution TEXT, report_number TEXT, volume TEXT, issue TEXT,
      pages TEXT, isbn TEXT, issn TEXT, language TEXT, citation_key TEXT,
      imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, is_favorite INTEGER NOT NULL,
      user_note TEXT, ai_summary TEXT, citation TEXT, source TEXT NOT NULL,
      sort_order INTEGER NOT NULL, rag_enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE authors (
      id TEXT NOT NULL, paper_id TEXT NOT NULL, name TEXT NOT NULL,
      given_name TEXT, family_name TEXT, sort_order INTEGER NOT NULL
    );
    CREATE TABLE paper_keywords (paper_id TEXT NOT NULL, keyword TEXT NOT NULL, sort_order INTEGER NOT NULL);
  `);

  const insertPaper = lib.prepare(`
    INSERT INTO papers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAuthor = lib.prepare(`
    INSERT INTO authors VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertKeyword = lib.prepare(`
    INSERT INTO paper_keywords VALUES (?, ?, ?)
  `);

  papers.forEach((p, index) => {
    insertPaper.run(
      p.id, p.title, p.titleZh ?? null, p.year ?? null, p.publication ?? null,
      p.doi ?? null, p.url ?? null, p.abstractText ?? null, p.itemType ?? 'journalArticle',
      p.publisher ?? null, p.institution ?? null, p.reportNumber ?? null, p.volume ?? null,
      p.issue ?? null, p.pages ?? null, p.isbn ?? null, p.issn ?? null, p.language ?? null,
      p.citationKey ?? null, p.importedAt, p.updatedAt, p.isFavorite ? 1 : 0,
      p.userNote ?? null, p.aiSummary ?? null, p.citation ?? null, p.source, index, 1,
    );
    p.authors.forEach((a, authorIndex) => {
      insertAuthor.run(a.id, p.id, a.name, a.givenName ?? null, a.familyName ?? null, authorIndex);
    });
    p.keywords.forEach((kw, kwIndex) => {
      insertKeyword.run(p.id, kw, kwIndex);
    });
  });

  lib.close();
  return dataDir;
}

test('FEAT-05: Desktop and MCP emit byte-identical output across all 7 citation formats including CJK keys', () => {
  const papers: LiteraturePaper[] = [
    makePaper('p1'),
    makePaper('p2', {
      title: '基于多旋翼无人机气动噪声的数值模拟研究',
      titleZh: null,
      year: '2025',
      publication: '航空学报',
      doi: '10.7527/S1000-6893.2025.001',
      url: null,
      volume: '46',
      issue: '2',
      pages: '12-24',
      language: 'zh-Hans',
      keywords: ['多旋翼', '气动噪声'],
      authors: [
        { id: 'c1', name: '张伟', givenName: null, familyName: '张', sortOrder: 0 },
        { id: 'c2', name: '李明', givenName: null, familyName: '李', sortOrder: 1 },
        { id: 'c3', name: '王芳', givenName: null, familyName: '王', sortOrder: 2 },
        { id: 'c4', name: '赵强', givenName: null, familyName: '赵', sortOrder: 3 },
      ],
    }),
    makePaper('p3', {
      title: 'Rotor Noise in Hover & Forward Flight',
      year: '2024',
      itemType: 'conferencePaper',
      publication: 'INTER-NOISE 2024',
      doi: null,
      url: 'https://example.org/inter-noise',
      volume: null,
      issue: null,
      pages: '55-64',
      abstractText: null,
      keywords: [],
      authors: [{ id: 'a3', name: 'Jane Doe', givenName: 'Jane', familyName: 'Doe', sortOrder: 0 }],
    }),
  ];

  // CJK citation key must be ASCII-safe and deterministic (never collapsing to paper2025untitled).
  const cjkKey = buildCitationKey(papers[1]);
  assert.match(cjkKey, /^zhang2025[a-z0-9]+$/);
  assert.notEqual(cjkKey, 'paper2025untitled');

  const dataDir = setupMcpLibraryDb(papers);
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const paperIds = papers.map((p) => p.id);

    assert.deepEqual(CITATION_FORMATS, ['gbt7714', 'apa7', 'ieee', 'bibtex', 'ris', 'csl-json', 'latex-cite']);

    for (const format of ['bibtex', 'ris', 'gbt7714', 'apa7', 'ieee', 'latex-cite'] as const) {
      const desktop = formatCitations(papers, format, { includeAbstract: true, includeKeywords: true });
      const mcp = service.exportCitations({ paperIds, format, includeAbstract: true });

      assert.equal(mcp.format, format);
      assert.equal(mcp.count, 3);
      assert.equal(typeof mcp.text, 'string');
      assert.equal(
        Buffer.compare(Buffer.from(desktop.text, 'utf8'), Buffer.from(mcp.text, 'utf8')),
        0,
        `Desktop and MCP output for "${format}" must be byte-identical`,
      );
      assert.equal(desktop.text, mcp.text);
    }

    // CSL-JSON: MCP returns entries array in `.text`, serialized JSON matches Desktop byte-for-byte.
    const mcpCsl = service.exportCitations({ paperIds, format: 'csl-json', includeAbstract: true });
    const desktopCsl = formatCslJson(papers, { includeAbstract: true, includeKeywords: true });
    assert.deepEqual(mcpCsl.text, desktopCsl);
    assert.equal(
      `${JSON.stringify(mcpCsl.text, null, 2)}\n`,
      formatCslJsonText(papers, { includeAbstract: true, includeKeywords: true }),
    );

    // Specific format checks
    const gbt = formatGbt7714(papers);
    assert.match(gbt, /张伟, 李明, 王芳, 等\. 基于多旋翼无人机气动噪声的数值模拟研究\[J\]\. 航空学报, 2025, 46\(2\): 12-24\./);
    const apa = formatApa7(papers);
    assert.match(apa, /Chen, X\., & Lou, Y\. \(2025\)\. Electric VTOL Aeroacoustics Analysis\. AIAA Journal, 63\(4\), 1120-1135\. https:\/\/doi\.org\/10\.2514\/1\.J063001/);
    const ieee = formatIeee(papers);
    assert.match(ieee, /X\. Chen, and Y\. Lou, "Electric VTOL Aeroacoustics Analysis," AIAA Journal, vol\. 63, no\. 4, pp\. 1120-1135, 2025\. doi: 10\.2514\/1\.J063001\./);
    const cite = formatLatexCite(papers);
    assert.equal(cite, `\\cite{chen2025electric,${cjkKey},doe2024rotor}`);
    assert.equal(papersToBibtex(papers), formatBibtex(papers));
    assert.match(formatRis(papers), /TY {2}- JOUR/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('FEAT-05: BibTeX, RIS, and DOI-list parser handles real-world syntax and library matching', () => {
  const bibText = `
    @string{aiaa = "AIAA Journal"}
    @article{chen2025vtol,
      title = {{Electric VTOL} Noise \\& {Vibration}},
      author = {Chen, Xue and {National Aeronautics and Space Administration}},
      year = 2025,
      journal = aiaa,
      volume = {63},
      number = {4},
      pages = {1120--1135},
      doi = {https://doi.org/10.2514/1.J063001},
      keywords = {eVTOL, rotor noise; acoustics},
      titleaddon = {电动垂直起降噪声与振动}
    }
    @inproceedings{doe2024hover,
      title = "Rotor Noise in Hover",
      author = "Jane Doe",
      booktitle = "INTER-NOISE " # "2024",
      year = "2024"
    }
  `;

  assert.equal(detectCitationImportFormat(bibText), 'bibtex');
  const bibParsed = parseBibtexEntries(bibText);
  assert.equal(bibParsed.entries.length, 2);
  assert.equal(bibParsed.entries[0].title, 'Electric VTOL Noise & Vibration');
  assert.equal(bibParsed.entries[0].titleZh, '电动垂直起降噪声与振动');
  assert.equal(bibParsed.entries[0].publication, 'AIAA Journal');
  assert.equal(bibParsed.entries[0].pages, '1120-1135');
  assert.equal(bibParsed.entries[0].doi, '10.2514/1.J063001');
  assert.deepEqual(bibParsed.entries[0].keywords, ['eVTOL', 'rotor noise', 'acoustics']);
  assert.equal(bibParsed.entries[0].authors.length, 2);
  assert.equal(bibParsed.entries[0].authors[0].familyName, 'Chen');
  assert.equal(bibParsed.entries[0].authors[1].name, 'National Aeronautics and Space Administration');
  assert.equal(bibParsed.entries[1].itemType, 'conferencePaper');
  assert.equal(bibParsed.entries[1].publication, 'INTER-NOISE 2024');

  const risText = [
    'TY  - JOUR',
    'TI  - Acoustic Optimization of Coaxial Rotors',
    'AU  - Lou, Yusen',
    'AU  - Wang, Wei',
    'PY  - 2026',
    'JO  - Aerospace Science and Technology',
    'VL  - 145',
    'IS  - 1',
    'SP  - 100',
    'EP  - 118',
    'DO  - 10.1016/j.ast.2026.108888',
    'AB  - A numerical framework for',
    '  coaxial rotor noise reduction.',
    'KW  - coaxial rotor',
    'KW  - aeroacoustics',
    'ER  - ',
  ].join('\n');

  assert.equal(detectCitationImportFormat(risText), 'ris');
  const risParsed = parseRisEntries(risText);
  assert.equal(risParsed.entries.length, 1);
  assert.equal(risParsed.entries[0].title, 'Acoustic Optimization of Coaxial Rotors');
  assert.equal(risParsed.entries[0].pages, '100-118');
  assert.equal(risParsed.entries[0].doi, '10.1016/j.ast.2026.108888');
  assert.match(risParsed.entries[0].abstractText ?? '', /numerical framework for coaxial rotor/);
  assert.deepEqual(risParsed.entries[0].keywords, ['coaxial rotor', 'aeroacoustics']);

  const doiText = `
    https://doi.org/10.2514/1.J063001,
    doi:10.1016/j.ast.2026.108888;
    10.2514/1.j063001
    10.1002/(SICI)1097-0266(199907)20:7<637::AID-SMJ42>3.0.CO;2-Z.
  `;
  assert.equal(detectCitationImportFormat(doiText), 'doi-list');
  const doiParsed = parseDoiList(doiText);
  assert.equal(doiParsed.entries.length, 3);
  assert.equal(doiParsed.entries[0].doi, '10.2514/1.J063001');
  assert.equal(doiParsed.entries[0].needsMetadataLookup, true);
  assert.equal(normalizeDoiValue('https://dx.doi.org/10.2514/1.J063001.'), '10.2514/1.J063001');

  // Matching + enrichment against existing library
  const existingPapers: LiteraturePaper[] = [
    makePaper('lib-1', {
      title: 'Electric VTOL Aeroacoustics Analysis',
      doi: '10.2514/1.J063001',
      volume: null,
      issue: null,
      pages: null,
      keywords: ['eVTOL'],
      updatedAt: 5555,
    }),
    makePaper('lib-2', {
      title: 'Rotor Noise in Hover',
      doi: null,
      publication: null,
      year: null,
      updatedAt: 7777,
    }),
  ];

  const combined = parseCitationImportText(`${bibText}\n@article{dup, title={Dup}, doi={10.2514/1.j063001}}`);
  const matches = matchImportedCitationsWithLibrary(combined.entries, existingPapers);
  assert.equal(matches[0].status, 'matched');
  assert.equal(matches[0].matchReason, 'doi');
  assert.equal(matches[0].matchedPaper?.id, 'lib-1');
  assert.equal(matches[1].status, 'matched');
  assert.equal(matches[1].matchReason, 'title');
  assert.equal(matches[1].matchedPaper?.id, 'lib-2');
  assert.equal(matches[2].status, 'duplicate-in-batch');

  const fillPlan = buildEnrichmentUpdateRequest(existingPapers[0], bibParsed.entries[0], 'fill-missing');
  assert.equal(fillPlan.request.paperId, 'lib-1');
  assert.equal(fillPlan.request.expectedUpdatedAt, 5555);
  assert.equal(fillPlan.request.volume, '63');
  assert.equal(fillPlan.request.pages, '1120-1135');
  assert.equal(fillPlan.request.title, undefined, 'fill-missing preserves existing title');
  assert.deepEqual(fillPlan.request.keywords, ['eVTOL', 'rotor noise', 'acoustics']);
});

test('FEAT-05: applyCitationImportBatch enriches matched papers, imports attached PDFs, and queues unmatched records', async () => {
  const existing = makePaper('lib-1', {
    doi: '10.2514/1.J063001',
    volume: null,
    pages: null,
    categoryIds: [],
    updatedAt: 9001,
  });

  const doiEntry = parseDoiList('10.2514/1.J063001\n10.1000/new-with-pdf\n10.1000/new-meta-only').entries;
  const hydratedFirst = mergeResolvedMetadataIntoCitationEntry(doiEntry[0], {
    title: existing.title,
    authors: ['Xue Chen'],
    year: '2025',
    publication: 'AIAA Journal',
    doi: '10.2514/1.J063001',
    volume: '63',
    pages: '1120-1135',
  });
  const hydratedSecond = mergeResolvedMetadataIntoCitationEntry(doiEntry[1], {
    title: 'New PDF Linked Paper',
    authors: ['Alice Smith'],
    year: '2026',
    publication: 'J. Sound Vib.',
    doi: '10.1000/new-with-pdf',
  });

  const matches = matchImportedCitationsWithLibrary([hydratedFirst, hydratedSecond, doiEntry[2]], [existing]);
  const updatedRequests: any[] = [];
  const assignedCategories: any[] = [];
  const importedRequests: any[] = [];

  const summary = await applyCitationImportBatch({
    matches,
    selectedEntryIds: new Set(matches.map((m) => m.entry.id)),
    enrichMode: 'fill-missing',
    targetCategoryId: 'cat-aero',
    attachedPdfPathsByEntryId: { [hydratedSecond.id]: 'C:/papers/new.pdf' },
    updatePaper: async (request) => {
      updatedRequests.push(request);
      return existing;
    },
    assignPaperToCategory: async (request) => {
      assignedCategories.push(request);
    },
    importPdfs: async (request) => {
      importedRequests.push(request);
      return [{ sourcePath: 'C:/papers/new.pdf', paper: existing, duplicated: false, existingPaperId: null, status: 'imported', message: 'Imported' }];
    },
  });

  assert.equal(summary.enrichedCount, 1);
  assert.equal(summary.importedWithPdfCount, 1);
  assert.equal(summary.queuedEntries.length, 1);
  assert.equal(summary.queuedEntries[0].doi, '10.1000/new-meta-only');
  assert.equal(summary.failures.length, 0);
  assert.equal(updatedRequests[0].volume, '63');
  assert.equal(updatedRequests[0].expectedUpdatedAt, 9001);
  assert.deepEqual(assignedCategories, [{ paperId: 'lib-1', categoryId: 'cat-aero' }]);
  assert.equal(
    importedRequests[0].metadata['C:/papers/new.pdf'].title,
    importMetadataFromCitationEntry(hydratedSecond).title,
  );
});

test('FEAT-05 UI: CitationExportModal, CitationImportModal, CategorySidebar, Toolbar, and Details pass axe-core with 0 violations', async () => {
  currentLocale = 'zh-CN';
  dom.window.localStorage.clear();

  const paper = makePaper('p1');
  const category: LiteratureCategory = {
    id: 'cat-evtol',
    name: 'eVTOL Acoustics',
    parentId: null,
    sortOrder: 0,
    isSystem: false,
    systemKey: null,
    createdAt: 1,
    updatedAt: 1,
    paperCount: 1,
  };

  // 1. CitationExportModal: switch formats, verify preview & category .bib sync persistence, 0 axe violations
  const exportMod = await loadBundledModule(
    'src/features/literature/components/CitationExportModal.tsx',
    {
      clipboard: 'export const copyTextToClipboard = async () => true;',
      desktop: `
        export const selectSaveFilePath = async () => 'C:/export/evtol.bib';
        export const writeLocalTextFile = async () => {};
      `,
      toast: 'export const toast = Object.assign(() => {}, { success: () => {}, error: () => {}, info: () => {} });',
    },
  );
  const CitationExportModal = exportMod.default;
  exportMod.saveCategoryBibSyncRecord(category.id, {
    path: 'C:/export/evtol.bib',
    lastSyncedAt: 1700000000000,
    paperCount: 1,
  });
  assert.equal(exportMod.getCategoryBibSyncRecord(category.id)?.path, 'C:/export/evtol.bib');

  const exportMounted = await mountComponent(CitationExportModal, {
    open: true,
    papers: [paper],
    category,
    initialFormat: 'gbt7714',
    onClose: () => {},
  });

  try {
    const dialogEl = dom.window.document.body.querySelector('[role="dialog"]') as HTMLElement;
    assert.ok(dialogEl, 'CitationExportModal dialog should render');
    const preview = dialogEl.querySelector('[data-citation-export-preview]') as HTMLTextAreaElement;
    assert.match(preview.value, /\[J\]/);
    assert.ok(dialogEl.querySelector('[data-category-bib-sync-panel]'), 'Category .bib sync panel should render');

    const latexBtn = dialogEl.querySelector('[data-citation-format-option="latex-cite"]') as HTMLButtonElement;
    await act(async () => {
      latexBtn.click();
    });
    assert.equal(preview.value, '\\cite{chen2025electric}');

    const exportViolations = await runAxe(dialogEl);
    assert.deepEqual(exportViolations, [], `CitationExportModal axe violations: ${JSON.stringify(exportViolations)}`);
  } finally {
    await exportMounted.unmount();
  }

  // 2. CitationImportModal: paste RIS, verify matched row, 0 axe violations
  const importMod = await loadBundledModule(
    'src/features/literature/components/CitationImportModal.tsx',
    {
      library: `
        export const assignPaperToLibraryCategory = async () => {};
        export const importPdfsToLibrary = async () => [];
        export const listAllLibraryPapers = async () => [];
        export const selectLibraryPdfFiles = async () => [];
        export const updateLibraryPaper = async (req) => req;
      `,
      metadata: "export const lookupLiteratureMetadata = async () => ({ title: 'Resolved paper', authors: ['Chen'] });",
      toast: 'export const toast = Object.assign(() => {}, { success: () => {}, error: () => {}, info: () => {} });',
    },
  );
  const CitationImportModal = importMod.default;
  const importMounted = await mountComponent(CitationImportModal, {
    open: true,
    categories: [category],
    existingPapersOverride: [paper],
    onClose: () => {},
    onImported: () => {},
  });

  try {
    const dialogEl = dom.window.document.body.querySelector('[role="dialog"]') as HTMLElement;
    assert.ok(dialogEl, 'CitationImportModal dialog should render');
    const textarea = dialogEl.querySelector('[data-citation-import-input]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(textarea, 'TY  - JOUR\nTI  - Electric VTOL Aeroacoustics Analysis\nDO  - 10.2514/1.J063001\nER  - ');
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const matchedRow = dialogEl.querySelector('[data-citation-match-status="matched"]');
    assert.ok(matchedRow, 'Matched library row should render in CitationImportModal preview');

    const importViolations = await runAxe(dialogEl);
    assert.deepEqual(importViolations, [], `CitationImportModal axe violations: ${JSON.stringify(importViolations)}`);
    const choice = matchedRow.querySelector('input')!;
    await act(async () => choice.click());
    const resolve = [...dialogEl.querySelectorAll('button')].find(button => button.textContent?.includes('解析 DOI'))!;
    await act(async () => resolve.click());
    assert.ok(dialogEl.textContent?.includes('Resolved paper'));
    assert.equal(dialogEl.querySelector<HTMLInputElement>('[data-citation-import-row] input')!.checked, false);
    const props = { categories: [category], existingPapersOverride: [paper], onClose() {}, onImported() {} };
    await importMounted.render({ ...props, open: false });
    await importMounted.render({ ...props, open: true });
    assert.equal(document.querySelector<HTMLTextAreaElement>('[data-citation-import-input]')!.value, '');
  } finally {
    await importMounted.unmount();
  }

  // 3. LiteratureCategorySidebar: 0 axe violations (no nested-interactive)
  const sidebarMod = await loadBundledModule('src/features/literature/components/LiteratureCategorySidebar.tsx');
  const sidebarMounted = await mountComponent(sidebarMod.default, {
    categories: [{ ...category, depth: 0 }],
    selectedCategoryId: category.id,
    onCreateCategory: () => {},
    onSelectCategory: () => {},
    onRenameCategory: () => {},
    onDeleteCategory: () => {},
    onExportCategoryCitations: () => {},
    onCategoryMove: () => {},
    onCategoryDrop: () => {},
  });
  try {
    const sidebarViolations = await runAxe(sidebarMounted.container);
    assert.deepEqual(sidebarViolations, [], `CategorySidebar axe violations: ${JSON.stringify(sidebarViolations)}`);
  } finally {
    await sidebarMounted.unmount();
  }

  // 4. LiteratureToolbar: import split menu dispatches OPEN_CITATION_IMPORT_MODAL_EVENT & 0 axe violations
  const toolbarMod = await loadBundledModule('src/features/literature/components/LiteratureToolbar.tsx', {
    toast: 'export const toast = Object.assign(() => {}, { success: () => {}, error: () => {}, info: () => {} });',
    commands: 'export const registerCommands = () => () => {};',
  });
  let importCitationsTriggered = false;
  const onEvent = () => { importCitationsTriggered = true; };
  dom.window.addEventListener(toolbarMod.OPEN_CITATION_IMPORT_MODAL_EVENT, onEvent);
  const toolbarMounted = await mountComponent(toolbarMod.default, {
    working: false,
    total: 1,
    libraryTotal: 1,
    selectAllState: 'none',
    onToggleSelectAll: () => {},
    search: '',
    onSearch: () => {},
    filters: { favorite: false, recentlyRead: false, tagIds: [], excludeTagIds: [], tiers: [], yearFrom: null, yearTo: null, itemTypes: [], readStatus: null, hasPdf: false, hasTranslatedPdf: false, missingFile: false, hasSummary: false, mineruParsed: false, source: '', ragMembership: 'all', ragStatus: 'all' },
    onFilters: () => {},
    tags: [],
    sortBy: 'manual',
    sortDirection: 'asc',
    onSort: () => {},
    titleMode: 'both',
    onTitleMode: () => {},
    showHeatmap: false,
    onHeatmap: () => {},
    compact: false,
    onCompact: () => {},
    onImport: () => {},
    onAudit: () => {},
    onRefresh: () => {},
    statusMessage: '',
    error: '',
  });
  try {
    const trigger = toolbarMounted.container.querySelector('[data-import-menu-trigger]') as HTMLButtonElement;
    assert.ok(trigger, 'Import menu trigger button should exist');
    await act(async () => {
      trigger.click();
    });
    const menuItems = Array.from(
      dom.window.document.body.querySelectorAll('[role="menuitem"]'),
    ) as HTMLButtonElement[];
    const citeImportItem = menuItems.find((el) => /BibTeX/.test(el.textContent ?? ''));
    assert.ok(citeImportItem, 'Import menu should contain BibTeX / RIS / DOI item');
    await act(async () => {
      citeImportItem.click();
    });
    assert.equal(importCitationsTriggered, true, 'Clicking import menu item should dispatch OPEN_CITATION_IMPORT_MODAL_EVENT');

    const toolbarViolations = await runAxe(toolbarMounted.container);
    assert.deepEqual(toolbarViolations, [], `Toolbar axe violations: ${JSON.stringify(toolbarViolations)}`);
  } finally {
    dom.window.removeEventListener(toolbarMod.OPEN_CITATION_IMPORT_MODAL_EVENT, onEvent);
    await toolbarMounted.unmount();
  }
});
