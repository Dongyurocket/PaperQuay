import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');

function createFixture({ isAppRunning = false } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-pdf-naming-'));
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
  const storageDir = path.join(dataDir, 'paperquay-data');
  const translatedDir = path.join(storageDir, 'translated-pdfs');
  mkdirSync(translatedDir, { recursive: true });

  const origPath = path.join(storageDir, '1-s2.0-messy-main.pdf');
  const transPath = path.join(translatedDir, 'retainpdf-0123456789abcdef01234567.pdf');
  writeFileSync(origPath, '%PDF-1.7\norig\n');
  writeFileSync(transPath, '%PDF-1.7\ntranslated\n');

  const store = createLibraryStore(appPaths);
  const library = store.load();
  library.settings.storageDir = storageDir;
  library.papers.push({
    id: 'paper-mcp-1',
    title: 'Tiltrotor Noise Control: A Wind Tunnel Study',
    titleZh: '倾转旋翼噪声控制风洞试验研究',
    year: '2026',
    publication: 'Aerospace Science and Technology',
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 100,
    updatedAt: 200,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [{ id: 'auth-1', name: 'Wei Zhang', givenName: 'Wei', familyName: 'Zhang', sortOrder: 0 }],
    tags: [],
    categoryIds: [],
    attachments: [
      {
        id: 'att-orig',
        paperId: 'paper-mcp-1',
        kind: 'pdf',
        originalPath: origPath,
        storedPath: origPath,
        relativePath: '1-s2.0-messy-main.pdf',
        language: null,
        fileName: '1-s2.0-messy-main.pdf',
        mimeType: 'application/pdf',
        fileSize: 14,
        contentHash: 'hash-orig',
        createdAt: 1,
        missing: false,
      },
      {
        id: 'att-trans',
        paperId: 'paper-mcp-1',
        kind: 'translated-pdf',
        originalPath: transPath,
        storedPath: transPath,
        relativePath: 'translated-pdfs/retainpdf-0123456789abcdef01234567.pdf',
        language: 'zh-CN',
        fileName: 'retainpdf-0123456789abcdef01234567.pdf',
        mimeType: 'application/pdf',
        fileSize: 20,
        contentHash: 'hash-trans',
        createdAt: 2,
        missing: false,
      },
    ],
  });
  store.save(library);

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => isAppRunning,
  });

  return {
    dataDir,
    origPath,
    transPath,
    store,
    service,
    close() {
      service.close?.();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('MCP preview_pdf_filename_normalization and normalize_pdf_filenames apply custom regex and support rollback', async () => {
  const fixture = createFixture({ isAppRunning: false });
  try {
    const overrideConfig = {
      originalTemplate: '{year}_{authorLast}_{title}',
      translatedTemplate: '{originalStem}_{language}',
      regexRules: [{
        id: 'r1',
        name: '去除副标题',
        enabled: true,
        scope: 'title',
        applyTo: 'both',
        pattern: ':\\s*.*$',
        flags: 'g',
        replacement: '',
      }],
    };

    const preview = await handleToolCall(fixture.service, 'preview_pdf_filename_normalization', {
      paperIds: ['paper-mcp-1'],
      overrideConfig,
    });
    assert.equal(preview.summary.renameCount, 2);
    assert.match(preview.planHash, /^[a-f0-9]{64}$/);
    const byId = new Map(preview.operations.map((op: { attachmentId: string }) => [op.attachmentId, op]));
    assert.equal((byId.get('att-orig') as { proposedFileName: string }).proposedFileName, '2026_Zhang_Tiltrotor_Noise_Control.pdf');
    assert.equal((byId.get('att-trans') as { proposedFileName: string }).proposedFileName, '2026_Zhang_Tiltrotor_Noise_Control_zh-CN.pdf');

    // 错误 planHash 被拒绝
    await assert.rejects(
      handleToolCall(fixture.service, 'normalize_pdf_filenames', {
        planHash: '0'.repeat(64),
        paperIds: ['paper-mcp-1'],
        overrideConfig,
      }),
      /PLAN_STALE/,
    );

    // 正常执行改名
    const applied = await handleToolCall(fixture.service, 'normalize_pdf_filenames', {
      planHash: preview.planHash,
      paperIds: ['paper-mcp-1'],
      overrideConfig,
    });
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.status, 'completed');
    assert.equal(applied.renamedCount, 2);
    assert.equal(existsSync(fixture.origPath), false);
    assert.equal(existsSync(fixture.transPath), false);
    const newOrigPath = applied.pathMap[fixture.origPath];
    const newTransPath = applied.pathMap[fixture.transPath];
    assert.equal(existsSync(newOrigPath), true);
    assert.equal(existsSync(newTransPath), true);
    assert.equal(path.basename(newOrigPath), '2026_Zhang_Tiltrotor_Noise_Control.pdf');
    assert.equal(path.basename(newTransPath), '2026_Zhang_Tiltrotor_Noise_Control_zh-CN.pdf');

    // 回滚恢复原文件名
    const rolledBack = await handleToolCall(fixture.service, 'normalize_pdf_filenames', {
      rollbackOperationId: applied.operationId,
    });
    assert.equal(rolledBack.mode, 'rollback');
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(rolledBack.rolledBackCount, 2);
    assert.equal(existsSync(fixture.origPath), true);
    assert.equal(existsSync(fixture.transPath), true);
  } finally {
    fixture.close();
  }
});

test('MCP normalize_pdf_filenames enforces allowWhileAppRunning and expectedPaperVersions guardrails', async () => {
  const fixture = createFixture({ isAppRunning: true });
  try {
    const preview = await handleToolCall(fixture.service, 'preview_pdf_filename_normalization', {
      paperIds: ['paper-mcp-1'],
    });

    // 桌面应用运行中且未开启 allowWhileAppRunning 时拒绝
    await assert.rejects(
      handleToolCall(fixture.service, 'normalize_pdf_filenames', {
        planHash: preview.planHash,
        paperIds: ['paper-mcp-1'],
      }),
      /allowWhileAppRunning|running/i,
    );

    // 开启 allowWhileAppRunning 但缺少或过期版本号时拒绝
    await assert.rejects(
      handleToolCall(fixture.service, 'normalize_pdf_filenames', {
        planHash: preview.planHash,
        paperIds: ['paper-mcp-1'],
        allowWhileAppRunning: true,
        expectedPaperVersions: { 'paper-mcp-1': 199 },
      }),
      /PAPER_CONFLICT/,
    );

    // 携带正确版本号放行
    const applied = await handleToolCall(fixture.service, 'normalize_pdf_filenames', {
      planHash: preview.planHash,
      paperIds: ['paper-mcp-1'],
      allowWhileAppRunning: true,
      expectedPaperVersions: { 'paper-mcp-1': 200 },
    });
    assert.equal(applied.renamedCount, 2);
  } finally {
    fixture.close();
  }
});
