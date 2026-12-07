import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');

test('outline cleans headings and honors parse edits from the application data directory', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-outline-test-'));
  try {
    const cacheRoot = path.join(dataDir, 'custom-cache');
    const service = new PaperQuayKnowledgeService({ dataDir });
    service.resolveMineruCacheDir = () => cacheRoot;
    service.getPaperDetails = () => ({ title: 'Test paper' });
    const cache = buildMineruCachePathCandidates(cacheRoot, {
      workspaceId: 'native-library:p1',
      itemKey: 'p1',
      title: 'Test paper',
    })[0];
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    mkdirSync(path.dirname(jsonPath), { recursive: true });
    writeFileSync(
      jsonPath,
      JSON.stringify([
        [
          {
            type: 'title',
            content: { title_content: ['ﬁnding ', { type: 'equation_inline', content: 'H<sub>2</sub>O' }] },
          },
          { type: 'title', content: { text: 'Deleted' } },
          { type: 'title', content: { text: 'Original' } },
        ],
      ]),
    );
    const editPath = parseEditFilePath({ dataDir }, jsonPath);
    mkdirSync(path.dirname(editPath), { recursive: true });
    writeFileSync(
      editPath,
      JSON.stringify({
        blocks: {
          'page-1-block-2': { hash: '12345678', deleted: true },
          'page-1-block-3': { hash: '12345678', text: '# ﬁ manually edited' },
        },
      }),
    );
    const result = service.getPaperOutline({ paperId: 'p1' });
    assert.deepEqual(
      result.sections.map((item: { title: string }) => item.title),
      ['finding H<sub>2</sub>O', 'ﬁ manually edited'],
    );
    writeFileSync(editPath, '{bad');
    assert.equal(service.getPaperOutline({ paperId: 'p1' }).sections.length, 3);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
