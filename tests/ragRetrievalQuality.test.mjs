import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);

const {
  applyPerPaperDiversityQuota,
  buildFtsMatchQuery,
  computeQueryTermCoverage,
  dedupeCrossSourceByPage,
  extractShortCoreTerms,
} = require('../src/shared/ragQueryUtils.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../src/shared/ragIndexVersions.cjs');
const {
  assembleNeighborSnippets,
  MAX_VECTOR_KNN_LIMIT,
  searchVectorChunks,
} = require('../electron/shared/ragSearch.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { embedTexts } = require('../electron/backend/utils.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { chunkNote, keywordNotes, noteSignature } = require('../electron/backend/noteSearch.cjs');
const { clearNoteSignatureCache, hybridNotes } = require('../electron/backend/noteHybridSearch.cjs');
const { retrieveNoteVectors } = require('../electron/backend/noteVectors.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildEmbeddingModelKey } = require('../src/shared/embeddingConfig.cjs');

// In-memory TS bundle so we test actual renderer TypeScript modules without touching %TEMP%.
const bundle = await build({
  stdin: {
    contents: `
      export {
        buildMineruRagChunks,
        buildPdfRagChunks,
        buildRagContextText,
        estimateRagTokens,
        filterRelevantRetrievals,
        formatChunkMetadataHeader,
        prepareReaderRagDocument,
      } from './src/features/reader/readerRag';
      export {
        extractTextFromMineruBlock,
        flattenMineruPages,
        htmlTableToMarkdown,
        parseMineruMarkdownPages,
      } from './src/services/mineru';
      export { resolveScopedLocalRag } from './src/services/localRag';
      export { buildRagEmbeddingModelKey } from './src/services/rag';
      export {
        buildRecentTurnSummary,
        cleanRewrittenQuery,
        rewriteQaQueryIfNeeded,
        shouldRewriteQaQuery,
      } from './src/services/qaQueryRewrite';
      export { buildQaContext, formatQaContextHint } from './src/features/reader/readerQaContext';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const compiled = { exports: /** @type {Record<string, any>} */ ({}) };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, compiled, compiled.exports);

const {
  buildMineruRagChunks,
  buildPdfRagChunks,
  buildRagContextText,
  estimateRagTokens,
  filterRelevantRetrievals,
  prepareReaderRagDocument,
  extractTextFromMineruBlock,
  flattenMineruPages,
  htmlTableToMarkdown,
  parseMineruMarkdownPages,
  resolveScopedLocalRag,
  buildRagEmbeddingModelKey,
  buildRecentTurnSummary,
  cleanRewrittenQuery,
  rewriteQaQueryIfNeeded,
  shouldRewriteQaQuery,
  buildQaContext,
  formatQaContextHint,
} = compiled.exports;

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

function makeWorkspaceItem(id, title = `Paper ${id}`) {
  return {
    itemKey: id,
    workspaceId: `native-library:${id}`,
    source: 'native-library',
    groupKey: '',
    title,
    creators: 'Zhang, Li',
    year: '2025',
    itemType: 'journalArticle',
    ragEnabled: true,
  };
}

// ---------------------------------------------------------------------------
// 1. 分块质量、中文断句、token 上限、公式保护、表格 Markdown 与元数据上下文头
// ---------------------------------------------------------------------------

test('Chinese chunking breaks on Chinese punctuation without spaces, enforces token ceiling, and protects display formulas', () => {
  // 无空格中文长段：应按句号切分且每片 token 估算不超过 512 上限（正文上限 420）。
  const zhSentence = '本文提出了一种面向复杂旋翼流场的高精度自适应网格计算方法，能够显著降低数值耗散并提升收敛速度。';
  const longZh = zhSentence.repeat(18);
  const zhBlocks = [{
    type: 'paragraph',
    blockId: 'p-zh-1',
    pageIndex: 0,
    blockIndex: 0,
    content: { text: longZh },
  }];
  const zhChunks = buildMineruRagChunks(zhBlocks);
  assert.ok(zhChunks.length >= 2, 'long Chinese paragraph should split into multiple chunks');
  for (const chunk of zhChunks) {
    assert.ok(
      estimateRagTokens(chunk.text) <= 460,
      `Chinese chunk exceeded safe token ceiling: ${estimateRagTokens(chunk.text)}`,
    );
  }
  // 首片应优先停在中文句号处，而不是粗暴截断在字中间。
  assert.ok(zhChunks[0].text.endsWith('。'), `expected Chinese sentence break, got tail: ${zhChunks[0].text.slice(-12)}`);

  // 公式保护：长文本含 $$...$$ 与 \begin{align}...\end{align}，切分不能截断公式内部。
  const formulaBlock = '$$\n\\mathcal{L}_{\\text{KL}}(\\theta) = \\sum_{i=1}^{N} p_i \\log \\frac{p_i}{q_i(\\theta)} + \\lambda \\|\\theta\\|_2^2\n$$';
  const alignBlock = '\\begin{align}\nx_{t+1} &= x_t - \\eta \\nabla f(x_t) \\\\\ny_{t+1} &= y_t + \\alpha (x_{t+1} - x_t)\n\\end{align}';
  const proseBefore = 'This section introduces the regularized optimization objective and step update. '.repeat(10);
  const proseAfter = 'Subsequent experiments validate the convergence bound across benchmarks. '.repeat(10);
  const mathText = `${proseBefore}\n\n${formulaBlock}\n\n${alignBlock}\n\n${proseAfter}`;
  const mathChunks = buildMineruRagChunks([{
    type: 'paragraph',
    blockId: 'p-math',
    pageIndex: 1,
    blockIndex: 0,
    content: { text: mathText },
  }]);
  assert.ok(mathChunks.length >= 2);
  for (const chunk of mathChunks) {
    const doubleDollarCount = (chunk.text.match(/\$\$/g) ?? []).length;
    assert.equal(doubleDollarCount % 2, 0, `display math $$ was split across chunks: ${chunk.text}`);
    const beginCount = (chunk.text.match(/\\begin\{align\}/g) ?? []).length;
    const endCount = (chunk.text.match(/\\end\{align\}/g) ?? []).length;
    assert.equal(beginCount, endCount, `\\begin{align} environment was split across chunks: ${chunk.text}`);
  }
});

test('HTML table converts to structured Markdown, repeats caption+header on split, preserves heading levels, renumbers uniqueChunks, and attaches metadata headers', () => {
  const html = `
    <table>
      <thead>
        <tr><th>Method</th><th>Error &plusmn; Std</th><th>Speedup (&ge; 2&times;)</th></tr>
      </thead>
      <tbody>
        <tr><td>Baseline &amp; L2</td><td>0.42 &plusmn; 0.03</td><td>1.0&times;</td></tr>
        <tr><td>Ours (RL)</td><td>0.18 &plusmn; 0.01</td><td>2.6&times;</td></tr>
      </tbody>
    </table>
  `;
  const md = htmlTableToMarkdown(html);
  assert.match(md, /^\| Method \| Error ± Std \| Speedup \(≥ 2×\) \|/m);
  assert.match(md, /^\| --- \| --- \| --- \|$/m);
  assert.match(md, /\| Baseline & L2 \| 0\.42 ± 0\.03 \| 1\.0× \|/);
  assert.match(md, /\| Ours \(RL\) \| 0\.18 ± 0\.01 \| 2\.6× \|/);

  // 超长表格切分：每片自动重复表注与表头行。
  const manyRows = Array.from({ length: 40 }, (_, i) =>
    `<tr><td>Model-Variant-${String(i + 1).padStart(2, '0')}</td><td>${(0.5 - i * 0.005).toFixed(3)}</td><td>${(10 + i * 0.4).toFixed(1)} ms</td></tr>`,
  ).join('');
  const longTableBlock = {
    type: 'table',
    blockId: 't-long',
    pageIndex: 2,
    blockIndex: 0,
    content: {
      table_caption: [{ content: 'Table 2: Ablation benchmark across 40 variants' }],
      table_body: `<table><tr><th>Variant</th><th>KL Loss</th><th>Latency</th></tr>${manyRows}</table>`,
    },
  };
  const extractedTable = extractTextFromMineruBlock(longTableBlock);
  assert.match(extractedTable, /Table 2: Ablation benchmark/);
  assert.match(extractedTable, /\| Variant \| KL Loss \| Latency \|/);

  const tableChunks = buildMineruRagChunks([longTableBlock], { paperTitle: 'Fast RL Control' });
  assert.ok(tableChunks.length >= 2, 'long table should split into multiple chunks');
  for (const chunk of tableChunks) {
    assert.ok(chunk.text.startsWith('[Paper: Fast RL Control]'), 'chunk should carry paper header');
    assert.match(chunk.text, /Table 2: Ablation benchmark/, 'every table slice must repeat caption');
    assert.match(chunk.text, /\| Variant \| KL Loss \| Latency \|/, 'every table slice must repeat header row');
    assert.match(chunk.text, /\| --- \| --- \| --- \|/, 'every table slice must repeat separator row');
  }

  // Markdown 标题 text_level 修复与层级 sectionPath + 元数据头 + uniqueChunks 连续重编号。
  const pages = parseMineruMarkdownPages([
    '# 1. Methodology',
    '',
    '## 1.1 KL Divergence Loss',
    '',
    'We minimize KL divergence between policy and reference distribution.',
    '',
    '## 1.2 Duplicate Check',
    '',
    'Same content.',
  ].join('\n'));
  const flat = flattenMineruPages(pages);
  assert.equal(flat[0].content.text_level, 1);
  assert.equal(flat[1].content.text_level, 2);

  // 人为构造重复块验证 uniqueChunks 去重后 chunkIndex 保持 0..N-1 连续。
  const dupBlock = { ...flat[2], blockId: flat[2].blockId };
  const prepared = prepareReaderRagDocument({
    item: makeWorkspaceItem('p-meta', 'Policy Optimization via KL'),
    settings: { ragSourceMode: 'hybrid' },
    mineruBlocks: [...flat, dupBlock],
    mineruDocumentText: '# 1. Methodology\n## 1.1 KL Divergence Loss\nWe minimize KL divergence.',
    pdfDocumentText: '# Page 1\nFirst page tail paragraph.\n# Page 2\nSecond page continuation.',
  });

  const mineruSource = prepared.sources.find((s) => s.sourceType === 'mineru-markdown');
  assert.ok(mineruSource);
  assert.equal(mineruSource.extractorVersion, MINERU_RAG_EXTRACTOR_VERSION);
  assert.equal(MINERU_RAG_EXTRACTOR_VERSION, 'mineru-chunks-v7');
  assert.deepEqual(
    mineruSource.chunks.map((c) => c.chunkIndex),
    mineruSource.chunks.map((_, idx) => idx),
    'uniqueChunks must re-index chunkIndex sequentially after deduplication',
  );
  const klChunk = mineruSource.chunks.find((c) => c.text.includes('KL divergence'));
  assert.ok(klChunk);
  assert.deepEqual(klChunk.sectionPath, ['1. Methodology', '1.1 KL Divergence Loss']);
  assert.ok(
    klChunk.text.startsWith('[Paper: Policy Optimization via KL | Section: 1. Methodology > 1.1 KL Divergence Loss]\n'),
    `unexpected metadata header: ${klChunk.text}`,
  );

  // pdf-text 跨页邻接扩展：page:0 命中能扩展到 page:1 邻接段。
  const pdfChunks = buildPdfRagChunks('# Page 1\nFirst page paragraph ends mid-thought.\n# Page 2\nSecond page continues the derivation.');
  const pdfContext = buildRagContextText({
    results: [{
      chunkId: pdfChunks[0].chunkId,
      sourceType: 'pdf-text',
      pageIndex: 0,
      blockId: null,
      text: pdfChunks[0].text,
      score: 0.1,
    }],
    topK: 1,
    mineruBlocks: [],
    preparedSources: [{ sourceType: 'pdf-text', sourceSignature: 's', chunks: pdfChunks }],
  });
  assert.match(pdfContext.documentText, /Second page continues the derivation/);
});

// ---------------------------------------------------------------------------
// 2. 双字中文/双字英文缩写召回、停用词剔除与相关性过滤重构
// ---------------------------------------------------------------------------

test('2-char Chinese terms and 2-char English acronyms recall via exact channel with word boundaries and exact channel tag', () => {
  const dir = makeTempDir('pq-rag-short-terms-');
  const store = createRagStore({ ragDatabasePath: path.join(dir, 'rag.sqlite') });
  try {
    assert.deepEqual(extractShortCoreTerms('模型、收敛与误差'), ['模型', '收敛', '误差']);
    assert.deepEqual(extractShortCoreTerms('RL and KL in 3D'), ['RL', 'KL', '3D']);
    // 4–6 字中文连续词生成 3 字重叠切分用于 FTS5 trigram。
    const ftsZh = buildFtsMatchQuery('收敛速度分析');
    assert.match(ftsZh, /"收敛速度分析"/);
    assert.match(ftsZh, /"收敛速"/);
    assert.match(ftsZh, /"敛速度"/);

    store.indexDocument({
      documentKey: 'doc-short',
      title: 'Short Terms Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-short',
      embeddingModelKey: 'model-short',
      totalChunkCount: 4,
      chunks: [
        { chunkId: 'c-world', chunkIndex: 0, pageIndex: 0, text: 'Hello world! This paragraph discusses curl and earl without reinforcement learning.', embedding: [1, 0, 0, 0] },
        { chunkId: 'c-rl', chunkIndex: 1, pageIndex: 1, text: 'We apply RL with a KL penalty to stabilize 3D reconstruction.', embedding: [0, 1, 0, 0] },
        { chunkId: 'c-zh', chunkIndex: 2, pageIndex: 2, text: '实验表明该模型在迭代 50 轮后快速收敛，预测误差下降 18%。', embedding: [0, 0, 1, 0] },
        { chunkId: 'c-noise', chunkIndex: 3, pageIndex: 3, text: 'Unrelated appendix listing hardware specifications and cables.', embedding: [0, 0, 0, 1] },
      ],
    });

    // 双字英文缩写 RL：即使向量指向无关块，仍能通过 exact 通道召回 c-rl，且不误匹配 "world"。
    const rlRes = /** @type {any} */ (store.retrieveDocumentChunks({
      documentKey: 'doc-short',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-short',
      sourceSignature: 'sig-short',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'RL',
      topK: 4,
      includeDiagnostics: true,
    }));
    const rlHit = rlRes.results.find((r) => r.chunkId === 'c-rl');
    assert.ok(rlHit, 'expected RL chunk to be recalled via exact channel');
    assert.ok(rlHit.channels?.includes('exact'), `expected exact channel tag, got ${JSON.stringify(rlHit.channels)}`);
    const worldHit = rlRes.results.find((r) => r.chunkId === 'c-world');
    assert.ok(!worldHit?.channels?.includes('exact'), '"world" must not trigger exact match for "RL"');

    // 双字中文术语：误差
    const zhRes = /** @type {any} */ (store.retrieveDocumentChunks({
      documentKey: 'doc-short',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-short',
      sourceSignature: 'sig-short',
      queryEmbedding: [0, 0, 0, 1],
      queryText: '误差',
      topK: 4,
      includeDiagnostics: true,
    }));
    const zhHit = zhRes.results.find((r) => r.chunkId === 'c-zh');
    assert.ok(zhHit, 'expected 2-char Chinese term "误差" to be recalled');
    assert.ok(zhHit.channels?.includes('exact'), `expected exact channel tag, got ${JSON.stringify(zhHit.channels)}`);
  } finally {
    store.close();
    cleanupDir(dir);
  }
});

test('English stopwords are stripped from FTS queries and filterRelevantRetrievals prunes noise even when isRrfScored=true', () => {
  const fts = buildFtsMatchQuery('What is the impact of the method in this paper?');
  assert.doesNotMatch(fts, /"(?:what|is|the|of|in|this|paper)"/i);
  assert.match(fts, /"impact"/i);
  assert.match(fts, /"method"/i);

  assert.equal(computeQueryTermCoverage('The impact of this method is huge.', 'What is the impact of the method?'), 1);
  assert.equal(computeQueryTermCoverage('The cat sat on the mat.', 'What is the impact of the method?'), 0);

  // RRF 融合结果携带 vectorDistance + termCoverage：无关噪声块即使带 fts 标记且 isRrfScored=true 也必须被截断。
  const candidates = [
    {
      chunkId: 'relevant',
      sourceType: 'mineru-markdown',
      pageIndex: 0,
      text: 'Impact of the proposed method on rotor acoustics.',
      score: 1 - 0.032,
      rrfScore: 0.032,
      vectorDistance: 0.12,
      distanceMetric: 'cosine',
      termCoverage: 1.0,
      channels: ['vector', 'fts'],
    },
    {
      chunkId: 'close-vector',
      sourceType: 'mineru-markdown',
      pageIndex: 1,
      text: 'Acoustic evaluation under hovering conditions.',
      score: 1 - 0.016,
      rrfScore: 0.016,
      vectorDistance: 0.2,
      distanceMetric: 'cosine',
      termCoverage: 0.0,
      channels: ['vector'],
    },
    {
      chunkId: 'stopword-noise',
      sourceType: 'mineru-markdown',
      pageIndex: 9,
      text: 'In the appendix of this paper we thank the funding agency.',
      score: 1 - 0.015,
      rrfScore: 0.015,
      vectorDistance: 0.92,
      distanceMetric: 'cosine',
      termCoverage: 0.0,
      channels: ['vector', 'fts'],
    },
  ];

  const kept = filterRelevantRetrievals(candidates, 6, { isRrfScored: true });
  assert.deepEqual(kept.map((r) => r.chunkId), ['relevant', 'close-vector']);
});

// ---------------------------------------------------------------------------
// 3. 向量预过滤、非 4096 过取、cosine 度量、section_id 邻接隔离 & 顺带修复
// ---------------------------------------------------------------------------

test('vector search uses cosine metric, pre-filters excluded docs & exact (doc,source) pairs, caps KNN <= 256, and avoids reading pruned text', () => {
  const dir = makeTempDir('pq-rag-vec-perf-');
  const dbPath = path.join(dir, 'rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });
  try {
    // 插入 40 篇 × 10 chunks = 400 条向量（超过 MAX_VECTOR_KNN_LIMIT=256），另含 1 篇被排除文献与 1 个异模型 source。
    for (let docIdx = 0; docIdx < 40; docIdx += 1) {
      const docKey = docIdx === 0 ? 'excluded-doc' : `doc-${docIdx}`;
      const chunks = Array.from({ length: 10 }, (_, c) => ({
        chunkId: `c-${c}`,
        chunkIndex: c,
        pageIndex: Math.floor(c / 2),
        sectionId: c < 5 ? 'sec-a' : 'sec-b',
        text: `${docKey} chunk ${c} body content`,
        embedding: docIdx === 0
          ? [1, 0, 0, 0] // 被排除文献向量最接近查询
          : [docIdx === 5 && c === 0 ? 0.99 : 0.2, 0.3, 0.4, 0.1],
      }));
      store.indexDocument({
        documentKey: docKey,
        title: docKey,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${docIdx}`,
        embeddingModelKey: 'model-v2',
        totalChunkCount: chunks.length,
        chunks,
      });
    }
    // 同一篇 doc-5 的 pdf-text 使用另一个模型（验证不会因笛卡尔积串模）。
    store.indexDocument({
      documentKey: 'doc-5',
      title: 'doc-5',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-5-pdf',
      embeddingModelKey: 'foreign-model',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'foreign-c', chunkIndex: 0, pageIndex: 0, text: 'foreign model chunk', embedding: [1, 0, 0, 0] }],
    });
    // doc-6 有 model-v2 的 pdf-text，确保 eligibleSourceTypes 同时包含 mineru-markdown 与 pdf-text（制造笛卡尔积测试条件）。
    store.indexDocument({
      documentKey: 'doc-6',
      title: 'doc-6',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-6-pdf',
      embeddingModelKey: 'model-v2',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'doc6-pdf', chunkIndex: 0, pageIndex: 0, text: 'doc 6 pdf chunk', embedding: [0.1, 0.9, 0, 0] }],
    });

    // 验证新建 vec0 表显式声明 distance_metric=cosine。
    const rawDb = new DatabaseSync(dbPath, { allowExtension: true });
    rawDb.enableLoadExtension(true);
    require('sqlite-vec').load(rawDb);
    rawDb.enableLoadExtension(false);

    try {
      const vecSql = String(rawDb.prepare("SELECT sql FROM sqlite_master WHERE name = 'rag_vec_4'").get()?.sql ?? '');
      assert.match(vecSql, /distance_metric=cosine/i, `expected cosine metric in vec0 schema, got: ${vecSql}`);

      // 用 prepare spy 拦截执行的 SQL 与 k 参数，验证绝不 k=4096 且第一阶段不 JOIN rag_chunks。
      const observedVecCalls = [];
      let hydratedRowCount = 0;
      const origPrepare = rawDb.prepare.bind(rawDb);
      rawDb.prepare = (sql) => {
        const stmt = origPrepare(sql);
        if (sql.includes('FROM rag_vec_4 v') && sql.includes('MATCH')) {
          assert.ok(!sql.includes('JOIN rag_chunks'), 'KNN phase must not join rag_chunks to read c.text before pruning');
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...args) => {
            observedVecCalls.push({ sql, k: args[1], docKeysArg: args[2] });
            return origAll(...args);
          };
        }
        if (sql.includes('FROM rag_chunks c') && sql.includes('c.id IN')) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...args) => {
            const rows = origAll(...args);
            hydratedRowCount += rows.length;
            return rows;
          };
        }
        return stmt;
      };

      const rows = /** @type {any} */ (searchVectorChunks)(rawDb, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 5,
        modelKey: 'model-v2',
        excludedDocumentKeys: new Set(['native-library:excluded-doc']),
        requireReady: true,
      });

      assert.equal(observedVecCalls.length, 1);
      assert.ok(observedVecCalls[0].k <= MAX_VECTOR_KNN_LIMIT, `k=${observedVecCalls[0].k} exceeded cap ${MAX_VECTOR_KNN_LIMIT}`);
      assert.ok(!String(observedVecCalls[0].docKeysArg).includes('excluded-doc'), 'excluded doc must be stripped before vec0 MATCH');
      assert.ok(hydratedRowCount <= 9, `expected pruned text hydration <= 9 rows, got ${hydratedRowCount}`);
      assert.ok(!rows.some((r) => r.documentKey === 'excluded-doc'));
      assert.ok(!rows.some((r) => r.chunkId === 'foreign-c'), 'exact (doc,source) check must block foreign model pair');
      assert.equal(rows[0].documentKey, 'doc-5');
      assert.equal(rows[0].distanceMetric, 'cosine');

      // 验证 assembleNeighborSnippets 按 section_id 分组隔离，不跨章节串段。
      const snippets = assembleNeighborSnippets(rawDb, [
        { documentKey: 'doc-5', sourceType: 'mineru-markdown', chunkId: 'c-4', text: 'doc-5 chunk 4 body content' },
        { documentKey: 'doc-5', sourceType: 'mineru-markdown', chunkId: 'c-5', text: 'doc-5 chunk 5 body content' },
      ]);
      const secASnippet = snippets.get(JSON.stringify(['doc-5', 'mineru-markdown', 'c-4']));
      const secBSnippet = snippets.get(JSON.stringify(['doc-5', 'mineru-markdown', 'c-5']));
      assert.ok(secASnippet && !secASnippet.includes('chunk 5'), `sec-a snippet leaked into sec-b: ${secASnippet}`);
      assert.ok(secBSnippet && !secBSnippet.includes('chunk 4'), `sec-b snippet leaked into sec-a: ${secBSnippet}`);
    } finally {
      rawDb.close();
    }

    // 验证 getChunkContext 的 stoppedAtSectionBoundary：窗口在章节内部满足时不误报 truncated=true。
    const midSection = store.getChunkContext({
      documentKey: 'doc-5',
      sourceType: 'mineru-markdown',
      chunkId: 'c-2',
      before: 1,
      after: 1,
    });
    assert.equal(midSection.status, 'ready');
    assert.equal(midSection.truncated, false, 'mid-section window with full before/after must not set truncated=true');
    assert.equal(midSection.truncationReason, null);

    // 紧贴章节边界的 c-4 向后请求 after=1 无法跨入 sec-b，此时应真实上报 truncated=true / boundary。
    const edgeSection = store.getChunkContext({
      documentKey: 'doc-5',
      sourceType: 'mineru-markdown',
      chunkId: 'c-4',
      before: 1,
      after: 1,
    });
    assert.equal(edgeSection.truncated, true);
    assert.equal(edgeSection.truncationReason, 'boundary');
  } finally {
    store.close();
    cleanupDir(dir);
  }
});

test('indexDocument defers rag_document_vectors rebuild until finalize and embedTexts supports keyless endpoint + 429/503 retry', async () => {
  const dir = makeTempDir('pq-rag-defer-');
  const dbPath = path.join(dir, 'rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });
  try {
    // 第一批 pending：不提前写 rag_document_vectors。
    store.indexDocument({
      documentKey: 'doc-batch',
      title: 'Batch Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b',
      embeddingModelKey: 'm-1',
      totalChunkCount: 2,
      deferDocumentVectorRebuild: true,
      chunks: [{ chunkId: 'b-1', chunkIndex: 0, pageIndex: 0, text: 'batch 1', embedding: [1, 0, 0, 0] }],
    });
    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const beforeFinalize = dbCheck.prepare("SELECT COUNT(*) AS n FROM rag_document_vectors WHERE document_key = 'doc-batch'").get().n;
      assert.equal(beforeFinalize, 0, 'pending/deferred batch must not rebuild rag_document_vectors');
    } finally {
      dbCheck.close();
    }

    store.indexDocument({
      documentKey: 'doc-batch',
      title: 'Batch Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b',
      embeddingModelKey: 'm-1',
      totalChunkCount: 2,
      deferDocumentVectorRebuild: true,
      chunks: [{ chunkId: 'b-2', chunkIndex: 1, pageIndex: 0, text: 'batch 2', embedding: [0, 1, 0, 0] }],
    });
    store.finalizeDocumentIndex({
      documentKey: 'doc-batch',
      title: 'Batch Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b',
      embeddingModelKey: 'm-1',
      totalChunkCount: 2,
      expectedChunkIds: ['b-1', 'b-2'],
    });

    const dbCheck2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const afterFinalize = dbCheck2.prepare("SELECT chunk_count FROM rag_document_vectors WHERE document_key = 'doc-batch'").get();
      assert.equal(afterFinalize?.chunk_count, 2);
    } finally {
      dbCheck2.close();
    }
  } finally {
    store.close();
    cleanupDir(dir);
  }

  // embedTexts：无 apiKey 本地端点不发 Authorization 头，且对 429/503 自动退避重试。
  let attempts = 0;
  /** @type {Array<string | undefined>} */
  const authHeaders = [];
  const server = createServer((req, res) => {
    attempts += 1;
    authHeaders.push(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      if (attempts === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      if (attempts === 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary unavailable' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.5, 0.5] }] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    const vectors = await embedTexts(['local ollama test'], {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: '',
      model: 'nomic-embed-text',
      timeoutSeconds: 10,
    });
    assert.equal(attempts, 3);
    assert.deepEqual(vectors, [[0.5, 0.5]]);
    assert.ok(authHeaders.every((h) => h === undefined), `expected no Authorization header for empty apiKey, got ${JSON.stringify(authHeaders)}`);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. library / MCP 多样性配额、跨源去重、native-library 排除与 pickVectorDimension 过滤 note
// ---------------------------------------------------------------------------

test('MCP and shared ranking enforce per-paper diversity quota, cross-source dedup, native-library exclusion, and note filtering in pickVectorDimension', async () => {
  // 纯函数校验：跨源同页去重 + 单篇多样性配额。
  const crossSource = dedupeCrossSourceByPage([
    { documentKey: 'p1', sourceType: 'mineru-markdown', pageIndex: 2, chunkId: 'm-1' },
    { documentKey: 'p1', sourceType: 'pdf-text', pageIndex: 2, chunkId: 'pdf-dup' },
    { documentKey: 'p2', sourceType: 'mineru-markdown', pageIndex: 0, chunkId: 'm-2' },
  ], 2);
  assert.deepEqual(crossSource.map((r) => r.chunkId), ['m-1', 'm-2']);

  const diversified = applyPerPaperDiversityQuota([
    { documentKey: 'p1', chunkId: 'a1' },
    { documentKey: 'p1', chunkId: 'a2' },
    { documentKey: 'p1', chunkId: 'a3' },
    { documentKey: 'p1', chunkId: 'a4' },
    { documentKey: 'p2', chunkId: 'b1' },
    { documentKey: 'p2', chunkId: 'b2' },
    { documentKey: 'p3', chunkId: 'c1' },
    { documentKey: 'p3', chunkId: 'c2' },
  ], 6, { maxChunksPerPaper: 2 });
  const counts = diversified.reduce((acc, row) => {
    acc[row.documentKey] = (acc[row.documentKey] || 0) + 1;
    return acc;
  }, /** @type {Record<string, number>} */ ({}));
  assert.ok(counts.p1 <= 2 && counts.p2 <= 2, `expected <=2 per paper, got ${JSON.stringify(counts)}`);
  assert.ok(diversified.some((r) => r.documentKey === 'p3'));

  // MCP 端到端验证：
  const dir = makeTempDir('pq-mcp-quality-');
  const libraryDb = new DatabaseSync(path.join(dir, 'paperquay-library.sqlite'));
  libraryDb.exec(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, rag_enabled INTEGER DEFAULT 1);
    INSERT INTO papers (id, title, rag_enabled) VALUES
      ('paper-1', 'Paper One', 1),
      ('paper-2', 'Paper Two', 1),
      ('paper-3', 'Paper Three', 1),
      ('paper-excluded', 'Excluded Paper', 0);
  `);
  libraryDb.close();

  const configPath = path.join(dir, '.settings', 'paperquay.config.json');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    settings: {
      embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
      embeddingModel: 'embed-q',
      embeddingDimensions: 4,
    },
    secrets: {},
  }));
  const modelKey = buildEmbeddingModelKey({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'embed-q',
    dimensions: 4,
  });

  const ragStore = createRagStore({ ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') });
  try {
    // 写入一条 note 索引（不同维度 8）：验证 pickVectorDimension 过滤 source_type != 'note'。
    ragStore.indexDocument({
      documentKey: 'note:n1',
      title: 'Note',
      sourceType: 'note',
      sourceSignature: 'sig-n1',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{ chunkId: 'n1:0', chunkIndex: 0, pageIndex: null, text: 'note body', embedding: [1, 0, 0, 0, 0, 0, 0, 0] }],
    });
    // paper-1 有 5 个高度相关 chunk + 1 个同页 pdf-text 冗余 chunk；paper-2 有 2 个 chunk；paper-excluded 用 native-library: 前缀入库。
    ragStore.indexDocument({
      documentKey: 'paper-1',
      title: 'Paper One',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-p1',
      embeddingModelKey: modelKey,
      totalChunkCount: 5,
      chunks: Array.from({ length: 5 }, (_, i) => ({
        chunkId: `p1-m-${i}`,
        chunkIndex: i,
        pageIndex: i,
        text: `Transformer attention scaling analysis variant ${i}`,
        embedding: [1, 0.01 * i, 0, 0],
      })),
    });
    ragStore.indexDocument({
      documentKey: 'paper-1',
      title: 'Paper One',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-p1-pdf',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'p1-pdf-0',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'Transformer attention scaling analysis variant 0 pdf copy',
        embedding: [1, 0, 0, 0],
      }],
    });
    ragStore.indexDocument({
      documentKey: 'paper-2',
      title: 'Paper Two',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-p2',
      embeddingModelKey: modelKey,
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'p2-m-0', chunkIndex: 0, pageIndex: 0, text: 'Transformer attention sparse routing paper two', embedding: [0.9, 0.1, 0, 0] },
        { chunkId: 'p2-m-1', chunkIndex: 1, pageIndex: 1, text: 'Transformer attention memory benchmark paper two', embedding: [0.85, 0.15, 0, 0] },
      ],
    });
    ragStore.indexDocument({
      documentKey: 'paper-3',
      title: 'Paper Three',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-p3',
      embeddingModelKey: modelKey,
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'p3-m-0', chunkIndex: 0, pageIndex: 0, text: 'Transformer attention linear complexity paper three', embedding: [0.82, 0.18, 0, 0] },
        { chunkId: 'p3-m-1', chunkIndex: 1, pageIndex: 1, text: 'Transformer attention kernel approximation paper three', embedding: [0.80, 0.20, 0, 0] },
      ],
    });
    ragStore.indexDocument({
      documentKey: 'native-library:paper-excluded',
      title: 'Excluded Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-ex',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{ chunkId: 'ex-0', chunkIndex: 0, pageIndex: 0, text: 'Transformer attention excluded paper', embedding: [1, 0, 0, 0] }],
    });
  } finally {
    ragStore.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir: dir,
    embedFn: async () => [1, 0, 0, 0],
  });
  try {
    const excluded = service.getExcludedPaperIds();
    assert.ok(excluded.has('paper-excluded'));
    assert.ok(excluded.has('native-library:paper-excluded'));

    const res = await service.searchKnowledgeBase({ query: 'Transformer attention', limit: 6, mode: 'hybrid' });
    assert.equal(res.retrievalMode, 'hybrid');
    assert.ok(!res.results.some((r) => String(r.documentKey).includes('paper-excluded')), 'native-library: excluded paper must never appear');
    assert.ok(!res.results.some((r) => r.chunkId === 'p1-pdf-0'), 'same-page pdf-text duplicate must yield to mineru-markdown');
    const p1Count = res.results.filter((r) => r.documentKey === 'paper-1').length;
    const p2Count = res.results.filter((r) => r.documentKey === 'paper-2').length;
    assert.ok(p1Count <= 3, `expected per-paper diversity cap <= 3 for paper-1, got ${p1Count}`);
    assert.ok(p2Count >= 2, `expected paper-2 to gain slots via diversity cap, got ${p2Count}`);

    // pickVectorDimension ignores excluded papers (both bare ID and native-library: prefix).
    const ragDb = service.getRagDb({ withVec: true });
    try {
      const onlyExcluded = service.pickVectorDimension(
        ragDb,
        modelKey,
        new Set(['paper-1', 'paper-2', 'paper-3', 'paper-excluded']),
      );
      assert.equal(onlyExcluded, null, 'pickVectorDimension must return null when all ready papers are excluded');

      const withIncluded = service.pickVectorDimension(ragDb, modelKey, excluded);
      assert.deepEqual(withIncluded, { dimension: 4, modelKeyMatched: true });
    } finally {
      ragDb?.close();
    }

    // When all papers are excluded in library.sqlite, hybrid search degrades to keyword cleanly.
    const libUpdate = new DatabaseSync(path.join(dir, 'paperquay-library.sqlite'));
    try {
      libUpdate.exec("UPDATE papers SET rag_enabled = 0 WHERE id IN ('paper-1', 'paper-2', 'paper-3')");
    } finally {
      libUpdate.close();
    }
    const allExcludedRes = await service.searchKnowledgeBase({ query: 'Transformer attention', limit: 6, mode: 'hybrid' });
    assert.equal(allExcludedRes.retrievalMode, 'keyword');
    assert.equal(allExcludedRes.total, 0);
    assert.match(String(('warning' in allExcludedRes && allExcludedRes.warning) || ''), /向量索引/);
  } finally {
    service.close();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. selected 单次嵌入复用 + 多轮指代 Query 改写（决策 D3）
// ---------------------------------------------------------------------------

test('selected scope reuses a single query embedding across N papers', async () => {
  const embedding = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'mock-key',
    model: 'embed-reuse',
    dimensions: 3,
    timeoutSeconds: 30,
  };
  const modelKey = buildRagEmbeddingModelKey(embedding);
  const docs = ['p1', 'p2', 'p3'].map((id) => ({
    item: makeWorkspaceItem(id),
    mineruBlocks: [{
      type: 'paragraph',
      blockId: `b-${id}`,
      pageIndex: 0,
      blockIndex: 0,
      content: { text: `Content for ${id} discussing aerodynamic drag reduction.` },
    }],
    mineruDocumentText: `Content for ${id} discussing aerodynamic drag reduction.`,
    pdfDocumentText: '',
  }));

  const preparedByDoc = new Map(docs.map((doc) => {
    const prep = prepareReaderRagDocument({
      item: doc.item,
      settings: { ragSourceMode: 'mineru-markdown' },
      mineruBlocks: doc.mineruBlocks,
      mineruDocumentText: doc.mineruDocumentText,
      pdfDocumentText: '',
    });
    return [prep.documentKey, prep.sources[0]];
  }));

  let embedCallCount = 0;
  const previousWindow = globalThis.window;
  globalThis.window = /** @type {any} */ ({
    paperquay: {
      invoke: async (command, args) => {
        if (command === 'rag_get_document_index_status') {
          const src = preparedByDoc.get(args.request.documentKey);
          return {
            documentKey: args.request.documentKey,
            sourceType: 'mineru-markdown',
            sourceSignature: src.sourceSignature,
            embeddingModelKey: modelKey,
            embeddingDimension: 3,
            totalChunkCount: src.chunks.length,
            chunkCount: src.chunks.length,
            indexedChunkCount: src.chunks.length,
            indexedAt: Date.now(),
            status: 'ready',
            extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          };
        }
        if (command === 'rag_embed_text') {
          embedCallCount += 1;
          return [0.8, 0.2, 0.0];
        }
        if (command === 'rag_retrieve_document_chunks') {
          const src = preparedByDoc.get(args.request.documentKey);
          return {
            results: [{
              documentKey: args.request.documentKey,
              chunkId: src.chunks[0].chunkId,
              sourceType: 'mineru-markdown',
              pageIndex: 0,
              blockId: src.chunks[0].blockId,
              text: src.chunks[0].text,
              score: 0.1,
              vectorDistance: 0.1,
            }],
            ftsStatus: 'searched',
            ftsHitCount: 1,
          };
        }
        throw new Error(`Unexpected IPC in test: ${command}`);
      },
    },
  });

  try {
    const result = await resolveScopedLocalRag({
      scope: { mode: 'selected', paperIds: ['p1', 'p2', 'p3'] },
      documents: docs,
      libraryItems: [],
      settings: {
        localRagEnabled: true,
        localRagTopK: 4,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 16,
      },
      embedding,
      question: 'Compare aerodynamic drag reduction across these papers.',
    });

    assert.equal(result.resolution.kind, 'retrieved');
    assert.equal(result.resolution.citations.length, 3);
    assert.equal(embedCallCount, 1, `expected exactly 1 shared query embedding call for 3 papers, got ${embedCallCount}`);
  } finally {
    globalThis.window = previousWindow;
  }
});

test('conditional query rewrite triggers on short/coreferential follow-ups, skips turn 1, falls back silently on timeout/error, and surfaces in QA context hint', async () => {
  const twoTurns = [
    { role: 'user', content: '这篇文章提出的 AeroNet 架构是怎么设计的？' },
    { role: 'assistant', content: 'AeroNet 使用双分支多尺度注意力模块提取旋翼流场特征。' },
    { role: 'user', content: '它的训练损失函数是什么？' },
    { role: 'assistant', content: '联合采用 L2 重建损失与 KL 散度正则项。' },
  ];

  // 第 1 轮（无历史）不触发；长自包含问句不触发；短追问与含指代词追问触发。
  assert.equal(shouldRewriteQaQuery('它的缺点呢？', []), false);
  assert.equal(shouldRewriteQaQuery('它的缺点呢？', twoTurns), true);
  assert.equal(shouldRewriteQaQuery('How does it compare with the baseline under high Reynolds number?', twoTurns), true);
  assert.equal(
    shouldRewriteQaQuery(
      'Explain the boundary conditions, mesh density, turbulence closure model, and Reynolds number setup used in Section 3.2 of the rotor simulation.',
      twoTurns,
    ),
    false,
  );
  assert.equal(buildRecentTurnSummary(twoTurns, 2).length, 4);
  assert.equal(
    cleanRewrittenQuery('<think>reasoning</think>\n检索词："AeroNet 架构的局限性与缺点"', '它的缺点呢？'),
    'AeroNet 架构的局限性与缺点',
  );

  // 正常改写：携带最近 2 轮、temperature=0、maxOutputTokens=120、timeoutMs=4000。
  /** @type {any} */
  let capturedPayload = null;
  const ok = await rewriteQaQueryIfNeeded({
    question: '它的局限性是什么？',
    history: twoTurns,
    enabled: true,
    llmOptions: { baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', paperTitle: 'AeroNet' },
    invokeRewrite: async (payload) => {
      capturedPayload = payload;
      return 'AeroNet 双分支多尺度注意力架构的局限性与缺点';
    },
  });
  assert.equal(ok.rewritten, true);
  assert.equal(ok.query, 'AeroNet 双分支多尺度注意力架构的局限性与缺点');
  assert.equal(capturedPayload.temperature, 0);
  assert.equal(capturedPayload.maxOutputTokens, 120);
  assert.equal(capturedPayload.timeoutMs, 4000);
  assert.equal(capturedPayload.recentTurns.length, 4);

  // 开关关闭：不调用模型直接返回原句。
  let calledWhenOff = false;
  const off = await rewriteQaQueryIfNeeded({
    question: '它的局限性是什么？',
    history: twoTurns,
    enabled: false,
    llmOptions: { baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    invokeRewrite: async () => {
      calledWhenOff = true;
      return 'should not run';
    },
  });
  assert.equal(calledWhenOff, false);
  assert.equal(off.rewritten, false);
  assert.equal(off.query, '它的局限性是什么？');

  // 超时/异常：静默回退原问句。
  const timedOut = await rewriteQaQueryIfNeeded({
    question: '它的局限性是什么？',
    history: twoTurns,
    enabled: true,
    timeoutMs: 30,
    llmOptions: { baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm' },
    invokeRewrite: async () => new Promise((resolve) => setTimeout(() => resolve('late'), 200)),
  });
  assert.equal(timedOut.rewritten, false);
  assert.equal(timedOut.query, '它的局限性是什么？');

  // QA 上下文状态展示改写后的检索词。
  const qaContext = buildQaContext({
    origin: 'local-rag',
    scopeMode: 'current',
    rewrittenQuery: ok.query,
    rag: {
      kind: 'retrieved',
      documentText: 'ctx',
      retrievedChunkCount: 2,
      citations: [],
      retrievals: [],
      ftsStatuses: ['searched'],
      ftsHitCount: 2,
    },
  });
  const hintZh = formatQaContextHint(qaContext, (zh) => zh);
  assert.match(hintZh, /已按上文改写检索词：AeroNet 双分支多尺度注意力架构的局限性与缺点/);
});

// ---------------------------------------------------------------------------
// 6. 笔记混合检索：单次 KNN、SHA-256 缓存与 BM25 排序
// ---------------------------------------------------------------------------

test('note hybrid search runs a single partitioned vec0 KNN across 100 notes, caches SHA-256 signatures, and sorts lexical hits by BM25', async () => {
  const dir = makeTempDir('pq-note-quality-');
  const ragDbPath = path.join(dir, 'paperquay-rag.sqlite');
  const notesDbPath = path.join(dir, 'paperquay-notes.sqlite');
  const ragStore = createRagStore({ ragDatabasePath: ragDbPath });
  const noteStore = createNoteStore({ dataDir: dir, notesDatabasePath: notesDbPath });

  try {
    // 验证中文笔记断句与 token 感知分块。
    const longZhNote = '强化学习在机器人控制中的奖励塑造直接决定了策略收敛速度和样本效率。'.repeat(18);
    const noteChunks = chunkNote({ id: 'n-zh', title: '中文笔记', content: longZhNote });
    assert.ok(noteChunks.length >= 2);
    assert.ok(noteChunks[0].text.endsWith('。'), `expected Chinese period break in note chunk, got: ${noteChunks[0].text.slice(-12)}`);

    // 1. 插入 100 篇笔记向量，验证 retrieveNoteVectors 只执行 1 次 vec0 MATCH（消除 N+1）。
    const docs = [];
    for (let i = 0; i < 100; i += 1) {
      const id = `n-${String(i).padStart(3, '0')}`;
      const sig = `sig-${id}`;
      docs.push({ id, signature: sig });
      ragStore.indexDocument({
        documentKey: `note:${id}`,
        title: `Note ${i}`,
        sourceType: 'note',
        sourceSignature: sig,
        embeddingModelKey: 'note-model',
        totalChunkCount: 1,
        chunks: [{
          chunkId: `note:${id}:0`,
          chunkIndex: 0,
          pageIndex: null,
          text: `Note ${i} content`,
          embedding: i === 42 ? [1, 0, 0, 0] : [0.1, 0.9, 0, 0],
        }],
      });
    }

    const rawRagDb = new DatabaseSync(ragDbPath, { allowExtension: true });
    rawRagDb.enableLoadExtension(true);
    require('sqlite-vec').load(rawRagDb);
    rawRagDb.enableLoadExtension(false);
    try {
      let vecMatchCount = 0;
      const origPrepare = rawRagDb.prepare.bind(rawRagDb);
      rawRagDb.prepare = (sql) => {
        const stmt = origPrepare(sql);
        if (sql.includes('FROM rag_vec_4') && sql.includes('MATCH')) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...args) => {
            vecMatchCount += 1;
            return origAll(...args);
          };
        }
        return stmt;
      };

      const hits = retrieveNoteVectors(rawRagDb, {
        queryEmbedding: [1, 0, 0, 0],
        modelKey: 'note-model',
        documents: docs,
        limit: 5,
      });
      assert.equal(vecMatchCount, 1, `expected exactly 1 batch KNN query for 100 notes, got ${vecMatchCount}`);
      assert.equal(hits[0].id, 'n-042');
    } finally {
      rawRagDb.close();
    }

    // 2. 验证 hybridNotes 签名缓存：冷搜索每篇最多算 1 次，重复搜索 0 次 SHA-256。
    clearNoteSignatureCache();
    const rawRows = [
      { id: 'c1', title: 'Note 1', content: 'Alpha content', content_text: 'Alpha content', content_json: null, updated_at: 1000 },
      { id: 'c2', title: 'Note 2', content: 'Beta content', content_text: 'Beta content', content_json: null, updated_at: 2000 },
    ];
    let hashCalls = 0;
    const countingSig = (note) => {
      hashCalls += 1;
      return noteSignature(note);
    };
    const hybridArgs = {
      query: 'Alpha',
      limit: 5,
      keyword: { rows: [rawRows[0]], channel: 'fts' },
      eligible: () => rawRows,
      embedding: { baseUrl: 'http://127.0.0.1/v1', model: 'm', dimensions: 3 },
      embed: async () => [1, 0, 0],
      retrieve: async () => [{ id: 'c1', score: 0.05, chunkId: 'note:c1:0' }],
      computeSignature: countingSig,
    };
    await hybridNotes(hybridArgs);
    assert.equal(hashCalls, 2, `cold search should hash each eligible note at most once, got ${hashCalls}`);
    await hybridNotes(hybridArgs);
    assert.equal(hashCalls, 2, `second search on unchanged notes should do 0 extra SHA-256 computations, got ${hashCalls}`);

    // 3. 验证 keywordNotes 按 bm25(notes_fts) 相关性排序而非 updated_at，并支持 2 字中文与双字英文缩写（且 RL 不误配 world）。
    const olderHighlyRelevant = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Transformer Attention Architecture',
      content: 'Attention mechanism and multi-head attention weights in Transformer attention blocks.',
    });
    const newerWeaklyRelevant = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Weekly Reading Log',
      content: 'Read several papers on robotics and briefly mentioned attention once in passing at the end of a long unrelated summary paragraph about hardware sensors, actuators, battery voltage, and thermal dissipation.',
    });
    const rlNote = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'RL Policy Notes',
      content: 'PPO is a classic RL algorithm.',
    });
    const worldNote = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Hello World',
      content: 'Real world deployment notes without reinforcement learning acronym.',
    });
    const zhShortNote = noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: '模型误差分析',
      content: '该模型的预测误差明显降低。',
    });

    // 确保 newerWeaklyRelevant 的 updated_at 严格大于 olderHighlyRelevant。
    const rawNotesDb = new DatabaseSync(notesDbPath);
    try {
      rawNotesDb.prepare('UPDATE notes SET updated_at = 1000 WHERE id = ?').run(olderHighlyRelevant.id);
      rawNotesDb.prepare('UPDATE notes SET updated_at = 9999999999 WHERE id = ?').run(newerWeaklyRelevant.id);

      const bm25Res = keywordNotes(rawNotesDb, { query: 'attention', limit: 5 });
      assert.equal(bm25Res.channel, 'fts');
      assert.equal(
        bm25Res.rows[0].id,
        olderHighlyRelevant.id,
        'BM25 relevance must rank title+dense-match note above newer weakly-matching note',
      );

      const rlSearch = keywordNotes(rawNotesDb, { query: 'RL', limit: 5 });
      assert.ok(rlSearch.rows.some((r) => r.id === rlNote.id), 'expected 2-char English acronym RL to match');
      assert.ok(!rlSearch.rows.some((r) => r.id === worldNote.id), '"RL" must not falsely match "world"');

      const zhSearch = keywordNotes(rawNotesDb, { query: '误差', limit: 5 });
      assert.ok(zhSearch.rows.some((r) => r.id === zhShortNote.id), 'expected 2-char Chinese term "误差" to match');
    } finally {
      rawNotesDb.close();
    }
  } finally {
    ragStore.close();
    noteStore.close();
    cleanupDir(dir);
  }
});


test('multi-letter scientific symbols generate bounded LaTeX variants', () => {
  const { extractShortSymbolTokens } = require('../src/shared/ragQueryUtils.cjs');
  for (const symbol of ['Re_c', 'Ma_inf', 'St_d', 'Nu_x', 'Pr_t', 'Kn_d', 'Cd_0', 'SPL_max']) {
    assert.deepEqual(extractShortSymbolTokens(symbol), [symbol]);
    const [base, sub] = symbol.split('_');
    const query = buildFtsMatchQuery(symbol);
    for (const variant of [symbol, `${base}_{${sub}}`, `\\mathrm{${base}}_{${sub}}`, `${base}${sub}`]) {
      assert.ok(query.includes(`"${variant}"`), `${symbol}: ${variant}`);
    }
  }
  assert.deepEqual(extractShortSymbolTokens('max_iterations'), []);
  assert.ok(extractShortSymbolTokens('C_L').includes('C_L'));
});

test('retrieveDocumentChunks enforces empty documentKeys allowlist, documentKey intersection, and all-excluded scope', () => {
  const dir = makeTempDir('pq-rag-scope-');
  const store = createRagStore({ ragDatabasePath: path.join(dir, 'rag.sqlite') });
  try {
    for (const [docKey, text, embedding] of [
      ['doc-1', 'Alpha hover rotor blade aerodynamics discussion.', [1, 0, 0, 0]],
      ['doc-2', 'Alpha hover rotor acoustic noise discussion.', [0.95, 0.05, 0, 0]],
    ]) {
      store.indexDocument({
        documentKey: docKey,
        title: docKey,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${docKey}`,
        embeddingModelKey: 'model-scope',
        totalChunkCount: 1,
        chunks: [{
          chunkId: `${docKey}-c0`,
          chunkIndex: 0,
          pageIndex: 0,
          text,
          embedding,
        }],
      });
    }

    const baseQuery = {
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-scope',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'Alpha hover rotor',
      topK: 4,
    };

    // 基线：未指定作用域时可检索全部 2 篇文献。
    const unscoped = /** @type {any[]} */ (store.retrieveDocumentChunks(baseQuery));
    assert.equal(unscoped.length, 2);

    // 1. 显式传入空数组白名单 documentKeys: [] 必须返回 0 条，绝不能退化为全库检索。
    assert.deepEqual(store.retrieveDocumentChunks({ ...baseQuery, documentKeys: [] }), []);
    const emptyDiag = /** @type {any} */ (store.retrieveDocumentChunks({
      ...baseQuery,
      documentKeys: [],
      includeDiagnostics: true,
      includeIndexCoverage: true,
    }));
    assert.deepEqual(emptyDiag, {
      results: [],
      ftsStatus: 'not-queried',
      ftsHitCount: 0,
      indexCoverage: { total: 0, excluded: 0, ready: 0, unavailable: 0 },
    });

    // 2. 同时传入冲突的 documentKey 与 documentKeys 必须求交集并返回 0 条。
    assert.deepEqual(
      store.retrieveDocumentChunks({ ...baseQuery, documentKey: 'doc-1', documentKeys: ['doc-2'] }),
      [],
    );
    const conflictDiag = /** @type {any} */ (store.retrieveDocumentChunks({
      ...baseQuery,
      documentKey: 'doc-1',
      documentKeys: ['doc-2'],
      includeDiagnostics: true,
    }));
    assert.deepEqual(conflictDiag, {
      results: [],
      ftsStatus: 'not-queried',
      ftsHitCount: 0,
    });

    // 同时传入相交的 documentKey 与 documentKeys 只命中交集 doc-1，不泄露 doc-2。
    const intersected = /** @type {any[]} */ (store.retrieveDocumentChunks({
      ...baseQuery,
      documentKey: 'doc-1',
      documentKeys: ['doc-1', 'doc-2'],
    }));
    assert.equal(intersected.length, 1);
    assert.equal(intersected[0].documentKey, 'doc-1');

    // 3. 白名单中全部条目均在 excludedDocumentKeys 中时返回 0 条，并给出准确 indexCoverage。
    assert.deepEqual(
      store.retrieveDocumentChunks({
        ...baseQuery,
        documentKeys: ['doc-1', 'doc-2'],
        excludedDocumentKeys: ['doc-1', 'native-library:doc-2'],
      }),
      [],
    );
    const allExcludedDiag = /** @type {any} */ (store.retrieveDocumentChunks({
      ...baseQuery,
      documentKeys: ['doc-1', 'doc-2'],
      excludedDocumentKeys: ['doc-1', 'native-library:doc-2'],
      includeDiagnostics: true,
      includeIndexCoverage: true,
    }));
    assert.deepEqual(allExcludedDiag, {
      results: [],
      ftsStatus: 'not-queried',
      ftsHitCount: 0,
      indexCoverage: { total: 2, excluded: 2, ready: 0, unavailable: 0 },
    });
  } finally {
    store.close();
    cleanupDir(dir);
  }
});
