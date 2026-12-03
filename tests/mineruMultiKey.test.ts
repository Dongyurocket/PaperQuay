import assert from 'node:assert/strict';
import test from 'node:test';

import { createRequire } from 'node:module';
import { parseMineruTokens } from '../src/services/mineru.ts';
import { parseMineruTokens as backendParseMineruTokens } from '../electron/backend/utils.cjs';

const require = createRequire(import.meta.url);
const {
  MAX_CLOUD_FILE_SIZE_BYTES,
  isOfficialMineruCloudEndpoint,
  planMineruCloudSplits,
} = require('../electron/backend/mineruCommands.cjs');

test('parseMineruTokens parses single token correctly', () => {
  const input = 'key_12345678';
  assert.deepEqual(parseMineruTokens(input), ['key_12345678']);
  assert.deepEqual(backendParseMineruTokens(input), ['key_12345678']);
});

test('parseMineruTokens handles empty, null and undefined inputs gracefully', () => {
  assert.deepEqual(parseMineruTokens(''), []);
  assert.deepEqual(parseMineruTokens('   '), []);
  assert.deepEqual(parseMineruTokens(null), []);
  assert.deepEqual(parseMineruTokens(undefined), []);
  assert.deepEqual(backendParseMineruTokens(''), []);
  assert.deepEqual(backendParseMineruTokens(null), []);
});

test('parseMineruTokens splits multiple keys by newlines, commas, semicolons', () => {
  const multiline = `
    key_one
    key_two
    key_three
  `;
  assert.deepEqual(parseMineruTokens(multiline), ['key_one', 'key_two', 'key_three']);
  assert.deepEqual(backendParseMineruTokens(multiline), ['key_one', 'key_two', 'key_three']);

  const commaSeparated = 'key_1, key_2; key_3\nkey_4';
  assert.deepEqual(parseMineruTokens(commaSeparated), ['key_1', 'key_2', 'key_3', 'key_4']);
  assert.deepEqual(backendParseMineruTokens(commaSeparated), ['key_1', 'key_2', 'key_3', 'key_4']);
});

test('parseMineruTokens deduplicates identical tokens and strips spaces', () => {
  const duplicates = 'key_abc\nkey_abc\n key_def \nkey_abc';
  assert.deepEqual(parseMineruTokens(duplicates), ['key_abc', 'key_def']);
  assert.deepEqual(backendParseMineruTokens(duplicates), ['key_abc', 'key_def']);
});

test('parseMineruTokens handles array input', () => {
  const list = [' key_1 ', '', 'key_2', 'key_1'];
  assert.deepEqual(parseMineruTokens(list), ['key_1', 'key_2']);
  assert.deepEqual(backendParseMineruTokens(list), ['key_1', 'key_2']);
});

test('MinerU 200-page limit error pattern is properly detected', () => {
  const serverMsg = 'number of pages exceeds limit (200 pages), please split the file and try again';
  const isPageLimit = serverMsg.toLowerCase().includes('200 pages') || serverMsg.toLowerCase().includes('exceeds limit');
  assert.equal(isPageLimit, true);

  const retryWithOcrRegex = /(api\s*token|authorization|unauthori[sz]ed|forbidden|http\s*(?:401|403)|upload url|upload failed|zip download|timed?\s*out|timeout|200\s*pages?|exceeds?\s*limit|200\s*页|页数超出)/i;
  assert.equal(retryWithOcrRegex.test(serverMsg), true);
});

test('isOfficialMineruCloudEndpoint separates official cloud from local/LAN self-hosted MinerU', () => {
  assert.equal(isOfficialMineruCloudEndpoint(''), true);
  assert.equal(isOfficialMineruCloudEndpoint('https://mineru.net/api/v4'), true);
  assert.equal(isOfficialMineruCloudEndpoint('http://127.0.0.1:8000/api/v4'), false);
  assert.equal(isOfficialMineruCloudEndpoint('http://localhost:3000/api/v4'), false);
  assert.equal(isOfficialMineruCloudEndpoint('http://192.168.1.42:8080/api/v4'), false);
});

test('planMineruCloudSplits skips splitting for local endpoints and enforces 200-page & 200MB limits on official cloud', () => {
  const localPlan = planMineruCloudSplits({
    isOfficialCloud: isOfficialMineruCloudEndpoint('http://127.0.0.1:8000/api/v4'),
    totalPageCount: 450,
    fileSizeBytes: 320 * 1024 * 1024,
  });
  assert.equal(localPlan, null, 'local self-hosted endpoint must not force cloud page/size splitting');

  const smallCloudPlan = planMineruCloudSplits({
    isOfficialCloud: isOfficialMineruCloudEndpoint('https://mineru.net/api/v4'),
    totalPageCount: 120,
    fileSizeBytes: 50 * 1024 * 1024,
  });
  assert.equal(smallCloudPlan, null);

  const pageSplitPlan = planMineruCloudSplits({
    isOfficialCloud: true,
    totalPageCount: 420,
    fileSizeBytes: 40 * 1024 * 1024,
  });
  assert.ok(Array.isArray(pageSplitPlan) && pageSplitPlan.length === 3);
  assert.deepEqual(
    pageSplitPlan.map((part: { startPage: number; endPage: number }) => [part.startPage, part.endPage]),
    [
      [1, 150],
      [151, 300],
      [301, 420],
    ],
  );

  // 100 页但体积 360 MB（超 200 MB 上限）：按 ~180 MB 安全目标每份约 50 页拆分
  const sizeSplitPlan = planMineruCloudSplits({
    isOfficialCloud: true,
    totalPageCount: 100,
    fileSizeBytes: 360 * 1024 * 1024,
  });
  assert.ok(Array.isArray(sizeSplitPlan) && sizeSplitPlan.length >= 2);
  assert.equal(sizeSplitPlan[0].startPage, 1);
  assert.equal(sizeSplitPlan[sizeSplitPlan.length - 1].endPage, 100);
  assert.ok(
    sizeSplitPlan[0].pageCount <= 50,
    `expected <=50 pages/part for 360MB PDF, got ${sizeSplitPlan[0].pageCount}`,
  );

  // 单页超过 200 MB 无法再拆分 -> 返回空数组供上层报错提示
  const unsplittable = planMineruCloudSplits({
    isOfficialCloud: true,
    totalPageCount: 1,
    fileSizeBytes: MAX_CLOUD_FILE_SIZE_BYTES + 1024,
  });
  assert.deepEqual(unsplittable, []);
});
