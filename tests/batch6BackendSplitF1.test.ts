import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function countLines(relativePath: string): number {
  const fullPath = path.join(rootDir, relativePath);
  assert.ok(fs.existsSync(fullPath), `Expected split module to exist: ${relativePath}`);
  const content = fs.readFileSync(fullPath, 'utf8');
  return content.split(/\r?\n/).length;
}

test('F1: backend utils.cjs and knowledgeMcpService.cjs split modules stay <= 800 lines', () => {
  const backendSplitFiles = [
    'electron/backend/utils.cjs',
    'electron/backend/sseStreamParser.cjs',
    'electron/backend/openAiRequestBuilder.cjs',
    'electron/backend/openAiTransport.cjs',
    'electron/backend/zipExtractor.cjs',
    'electron/mcp/knowledgeMcpService.cjs',
    'electron/mcp/domains/shared.cjs',
    'electron/mcp/domains/mineruTableHelpers.cjs',
    'electron/mcp/domains/mineru.cjs',
    'electron/mcp/domains/papers.cjs',
    'electron/mcp/domains/papersWrite.cjs',
    'electron/mcp/domains/translatedPdfs.cjs',
    'electron/mcp/domains/notes.cjs',
    'electron/mcp/domains/rag.cjs',
    'electron/mcp/domains/graph.cjs',
    'electron/mcp/domains/zotero.cjs',
    'src/features/reader/hooks/useReaderQa.ts',
    'src/features/reader/hooks/useQaSessions.ts',
    'src/features/reader/hooks/useQaStreaming.ts',
    'src/features/reader/hooks/useQaCitations.ts',
    'src/features/reader/hooks/qaHookHelpers.ts',
  ];

  for (const relativePath of backendSplitFiles) {
    const lines = countLines(relativePath);
    assert.ok(
      lines <= 800,
      `Expected ${relativePath} to be <= 800 lines, got ${lines}`,
    );
  }
});

test('F1: consolidated 6 duplicate utility groups stay single-source', () => {
  // 1. ragQueryUtils reuses typographyNormalize instead of duplicating ligature/typography tables
  const ragQueryUtils = fs.readFileSync(path.join(rootDir, 'src/shared/ragQueryUtils.cjs'), 'utf8');
  assert.match(ragQueryUtils, /require\(['"]\.\/typographyNormalize\.cjs['"]\)/);

  // 2. htmlEntities is shared by markdown, tableTranslation, and mineruTableHelpers
  assert.ok(fs.existsSync(path.join(rootDir, 'src/shared/htmlEntities.cjs')));
  for (const consumer of [
    'src/utils/markdown.ts',
    'src/utils/tableTranslation.ts',
    'electron/mcp/domains/mineruTableHelpers.cjs',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /htmlEntities\.cjs/, `${consumer} should reuse src/shared/htmlEntities.cjs`);
  }

  // 3. domSelection is shared by pdfPageDomUtils, BlockViewer, and blockViewerContent
  assert.ok(fs.existsSync(path.join(rootDir, 'src/utils/domSelection.ts')));
  for (const consumer of [
    'src/features/pdf/pdfPageDomUtils.ts',
    'src/features/blocks/BlockViewer.tsx',
    'src/features/blocks/blockViewerContent.tsx',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /domSelection/, `${consumer} should reuse src/utils/domSelection.ts`);
  }

  // 4. textFormat is shared by MultiBlockSelectionBar and NoteDistillPreviewPanel
  assert.ok(fs.existsSync(path.join(rootDir, 'src/utils/textFormat.ts')));
  for (const consumer of [
    'src/features/blocks/MultiBlockSelectionBar.tsx',
    'src/features/notes/NoteDistillPreviewPanel.tsx',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /formatCompactCharCount/, `${consumer} should reuse src/utils/textFormat.ts`);
  }

  // 5. recordVersion & sqliteVec are shared in electron/shared
  assert.ok(fs.existsSync(path.join(rootDir, 'electron/shared/recordVersion.cjs')));
  assert.ok(fs.existsSync(path.join(rootDir, 'electron/shared/sqliteVec.cjs')));
  for (const consumer of [
    'electron/backend/libraryDatabaseStore.cjs',
    'electron/mcp/domains/shared.cjs',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /recordVersion\.cjs/, `${consumer} should reuse electron/shared/recordVersion.cjs`);
  }
  for (const consumer of [
    'electron/backend/rag/schema.cjs',
    'electron/backend/backupDatabaseWorker.cjs',
    'electron/backend/backupImport.cjs',
    'electron/backend/backupSources.cjs',
    'electron/mcp/domains/shared.cjs',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /sqliteVec\.cjs/, `${consumer} should reuse electron/shared/sqliteVec.cjs`);
  }

  // 6. pathUtils is shared across backend path consumers
  assert.ok(fs.existsSync(path.join(rootDir, 'electron/shared/pathUtils.cjs')));
  for (const consumer of [
    'electron/backend/pathPolicy.cjs',
    'electron/backend/fileCommands.cjs',
    'electron/backend/mineruCommands.cjs',
    'electron/backend/mineruCacheCommands.cjs',
    'electron/backend/noteVault.cjs',
    'electron/backend/libraryCommands.cjs',
    'electron/backend/translatedPdfAttachments.cjs',
  ]) {
    const text = fs.readFileSync(path.join(rootDir, consumer), 'utf8');
    assert.match(text, /pathUtils\.cjs/, `${consumer} should reuse electron/shared/pathUtils.cjs`);
  }
});
