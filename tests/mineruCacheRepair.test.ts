import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';

import {
  repairMineruCacheImages,
  prepareMineruCacheForReparse,
  finishMineruCacheReparse,
  createMineruCacheCommands,
} from '../electron/backend/mineruCacheCommands.cjs';

async function createCacheFixture(options: {
  images: string[];
  contentList: unknown;
}) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-cache-repair-'));

  await fsp.mkdir(path.join(directory, 'images'), { recursive: true });
  for (const name of options.images) {
    await fsp.writeFile(path.join(directory, 'images', name), 'fake-image');
  }
  await fsp.writeFile(
    path.join(directory, 'content_list_v2.json'),
    JSON.stringify(options.contentList, null, 2),
    'utf8',
  );

  return directory;
}

test('repairMineruCacheImages rewrites missing refs to the unique part_N_ file', async () => {
  const directory = await createCacheFixture({
    images: ['part_1_aaa.jpg', 'part_2_bbb.jpg'],
    // 页字典形状（MinerU v2 / 拆分合并产物）
    contentList: [
      {
        0: { type: 'image', content: { image_source: { path: 'images/aaa.jpg' } } },
        1: { type: 'image', content: { image_source: { path: 'images/bbb.jpg' } } },
      },
    ],
  });

  try {
    const report = await repairMineruCacheImages({ directory });

    assert.equal(report.fixed, 2);
    assert.equal(report.unresolved, 0);
    assert.deepEqual(report.changedFiles, ['content_list_v2.json']);

    const repaired = JSON.parse(
      await fsp.readFile(path.join(directory, 'content_list_v2.json'), 'utf8'),
    );

    // 形状保持：仍是页字典
    assert.equal(Array.isArray(repaired), true);
    assert.equal(repaired[0]['0'].content.image_source.path, 'images/part_1_aaa.jpg');
    assert.equal(repaired[0]['1'].content.image_source.path, 'images/part_2_bbb.jpg');
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('repair sidecar IPC round-trips atomically in a temporary cache directory', async () => {
  const directory = await createCacheFixture({ images: [], contentList: [] });
  const commands = createMineruCacheCommands({
    appPaths: { mineruCacheDir: directory },
    pathPolicy: { isReadAllowed: (target: string) => target.startsWith(directory) },
  });
  const patch = { schemaVersion: 1, sourceSignature: 'content_list_v2.json:1:2', pdfFingerprint: '3:4', blocks: {} };
  try {
    const write = await commands.write_mineru_repair_patch({ directory, patch });
    assert.equal(write.saved, true);
    const read = await commands.read_mineru_repair_patch({ directory });
    assert.deepEqual(read.patch, patch);
    assert.match(read.sourceSignature, /^content_list_v2\.json:/);
    assert.equal(read.fallbackOriginPdfPath, null);
    await assert.rejects(commands.write_mineru_repair_patch({ directory, patch: { schemaVersion: 2, blocks: {} } }), /Invalid PDF.js repair patch/);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('repair sidecar fingerprints an authorized absolute PDF outside its cache directory', async () => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-repair-abs-'));
  const cache = path.join(directory, 'cache');
  const sourcePdf = path.join(directory, 'source.pdf');
  await fsp.mkdir(cache);
  await fsp.writeFile(path.join(cache, 'content_list.json'), '[]');
  await fsp.writeFile(sourcePdf, 'synthetic pdf bytes');
  const commands = createMineruCacheCommands({
    appPaths: { mineruCacheDir: cache },
    pathPolicy: { isReadAllowed: (target: string) => target.startsWith(directory) },
  });
  try {
    const stat = await fsp.stat(sourcePdf);
    const result = await commands.read_mineru_repair_patch({ directory: cache, pdfPath: sourcePdf });
    assert.equal(result.pdfFingerprint, `${stat.size}:${stat.mtimeMs}`);
    assert.match(result.sourceSignature, /^content_list\.json:/);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('repairMineruCacheImages is idempotent and leaves correct refs untouched', async () => {
  const directory = await createCacheFixture({
    images: ['part_1_aaa.jpg', 'present.jpg'],
    contentList: [
      {
        0: { type: 'image', content: { image_source: { path: 'images/part_1_aaa.jpg' } } },
        1: { type: 'image', content: { image_source: { path: 'images/present.jpg' } } },
        2: { type: 'image', img_path: 'images/aaa.jpg' },
      },
    ],
  });

  try {
    const first = await repairMineruCacheImages({ directory });
    assert.equal(first.scannedRefs, 3);
    assert.equal(first.fixed, 1);
    assert.equal(first.unresolved, 0);

    const second = await repairMineruCacheImages({ directory });
    assert.equal(second.fixed, 0);
    assert.deepEqual(second.changedFiles, []);
    // 第二次调用命中进程内记忆化：不再重复解析 JSON，也不重复上报修复条数
    assert.equal(second.memoized, true);
    assert.equal(second.unresolved, 0);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('repairMineruCacheImages refuses to guess when several candidates exist', async () => {
  // 两个分卷都产出了同名图片：改写会让引用指向错误的那一张，必须保持原样。
  const directory = await createCacheFixture({
    images: ['part_1_dup.jpg', 'part_2_dup.jpg'],
    contentList: [{ 0: { type: 'image', content: { image_source: { path: 'images/dup.jpg' } } } }],
  });

  try {
    const report = await repairMineruCacheImages({ directory });

    assert.equal(report.fixed, 0);
    assert.equal(report.unresolved, 1);
    assert.deepEqual(report.unresolvedSamples, ['images/dup.jpg']);

    const untouched = JSON.parse(
      await fsp.readFile(path.join(directory, 'content_list_v2.json'), 'utf8'),
    );
    assert.equal(untouched[0]['0'].content.image_source.path, 'images/dup.jpg');
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('repairMineruCacheImages ignores non-asset strings and remote or absolute paths', async () => {
  const directory = await createCacheFixture({
    images: ['part_1_aaa.jpg'],
    contentList: [
      {
        0: {
          type: 'paragraph',
          content: { paragraph_content: [{ type: 'text', content: 'see images/aaa.jpg in text' }] },
        },
        1: { type: 'image', content: { image_source: { path: 'https://example.com/a.jpg' } } },
        2: { type: 'image', content: { image_source: { path: 'C:\\abs\\a.jpg' } } },
      },
    ],
  });

  try {
    const report = await repairMineruCacheImages({ directory });

    assert.equal(report.fixed, 0);
    assert.equal(report.unresolved, 0);
    // 正文里的同名字符串与远程/绝对路径都不算结构性资源引用
    assert.equal(report.scannedRefs, 2);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('prepareMineruCacheForReparse backs up derived caches and clears parse outputs', async () => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-reparse-'));

  try {
    await fsp.mkdir(path.join(directory, 'images'), { recursive: true });
    await fsp.mkdir(path.join(directory, 'translations'), { recursive: true });
    await fsp.mkdir(path.join(directory, 'summaries'), { recursive: true });
    await fsp.mkdir(path.join(directory, 'translations.bak-1'), { recursive: true });

    await fsp.writeFile(path.join(directory, 'content_list_v2.json'), '[]', 'utf8');
    await fsp.writeFile(path.join(directory, 'full.md'), '# doc', 'utf8');
    await fsp.writeFile(path.join(directory, 'middle.json'), '{}', 'utf8');
    await fsp.writeFile(path.join(directory, 'images', 'a.jpg'), 'image', 'utf8');
    await fsp.writeFile(path.join(directory, 'translations', 'zh.json'), '{}', 'utf8');
    await fsp.writeFile(path.join(directory, 'summaries', 'x.json'), '{}', 'utf8');
    await fsp.writeFile(path.join(directory, 'paper_reader_manifest.json'), '{}', 'utf8');

    const result = await prepareMineruCacheForReparse({ directory });

    // 解析产物被清除
    assert.deepEqual(result.removedFiles.sort(), ['content_list_v2.json', 'full.md', 'middle.json']);
    // 上一代备份被清理，避免无限堆积
    assert.deepEqual(result.removedStaleBackups, ['translations.bak-1']);
    // 译文 / 摘要 / 图片被备份而不是删除
    assert.deepEqual(result.backups.map((item: { name: string }) => item.name).sort(), [
      'images',
      'summaries',
      'translations',
    ]);

    assert.equal(await fsp.stat(path.join(directory, 'translations')).catch(() => null), null);
    const manifestStillThere = await fsp
      .stat(path.join(directory, 'paper_reader_manifest.json'))
      .catch(() => null);
    assert.ok(manifestStillThere, 'manifest should survive so pdfPath stays resolvable');

    const backups = result.backups as Array<{ name: string; backupName: string }>;
    const translationBackup = backups.find((item) => item.name === 'translations');
    assert.ok(translationBackup);
    assert.ok(
      await fsp.stat(path.join(directory, translationBackup.backupName, 'zh.json')),
      'backup must keep the previous translations',
    );

    await finishMineruCacheReparse({ directory, success: true });
    for (const backup of backups) {
      assert.equal(
        await fsp.stat(path.join(directory, backup.backupName)).catch(() => null),
        null,
        'successful re-parse should drop the backup generation',
      );
    }
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('finishMineruCacheReparse keeps backups when the re-parse failed', async () => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-reparse-fail-'));

  try {
    await fsp.mkdir(path.join(directory, 'translations'), { recursive: true });
    await fsp.writeFile(path.join(directory, 'translations', 'zh.json'), '{}', 'utf8');

    const result = await prepareMineruCacheForReparse({ directory });
    const backupName = result.backups[0].backupName;

    const finished = await finishMineruCacheReparse({ directory, success: false });

    assert.deepEqual(finished.removed, []);
    assert.ok(await fsp.stat(path.join(directory, backupName)), 'failed re-parse must keep the backup');
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('prepareMineruCacheForReparse backs up layout, repair sidecar, and legacy UUID outputs', async () => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-reparse-uuid-'));
  const uuidOutputs = [
    '01234567-89ab-cdef-0123-456789abcdef_content_list.json',
    '11234567-89ab-cdef-0123-456789abcdef_content_list_v2.json',
    '21234567-89ab-cdef-0123-456789abcdef_model.json',
    '31234567-89ab-cdef-0123-456789abcdef_origin.pdf',
  ];
  const extraFiles = ['layout.json', 'pdfjs_repair_patch.json', ...uuidOutputs];
  try {
    for (const name of extraFiles) await fsp.writeFile(path.join(directory, name), name);
    const result = await prepareMineruCacheForReparse({ directory });
    assert.deepEqual(
      result.backups.map((entry: { name: string }) => entry.name).sort(),
      extraFiles.slice().sort(),
    );
    for (const name of extraFiles) {
      assert.equal(await fsp.stat(path.join(directory, name)).catch(() => null), null, `${name} leaves the active root`);
    }
    const failed = await finishMineruCacheReparse({ directory, success: false });
    assert.deepEqual(failed.removed, []);
    for (const backup of result.backups) {
      assert.ok(await fsp.stat(path.join(directory, backup.backupName)), `${backup.name} survives failed reparse`);
    }
    const completed = await finishMineruCacheReparse({ directory, success: true });
    assert.equal(completed.removed.length, extraFiles.length);
    for (const backup of result.backups) {
      assert.equal(await fsp.stat(path.join(directory, backup.backupName)).catch(() => null), null);
    }
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test('prune_mineru_cache_orphans previews safely, keeps newest per suffix, and is idempotent', async () => {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-orphan-prune-'));
  const cacheDir = path.join(rootDir, 'paper-a');
  const oldUuid = '01234567-89ab-cdef-0123-456789abcdef';
  const newUuid = 'f1234567-89ab-cdef-0123-456789abcdef';
  const suffixes = ['origin.pdf', 'content_list_v2.json', 'content_list.json', 'model.json'];
  const commands = createMineruCacheCommands({
    appPaths: { mineruCacheDir: rootDir },
    pathPolicy: {
      isReadAllowed: (target: string) => path.resolve(target).startsWith(rootDir),
      isWriteAllowed: (target: string) => path.resolve(target).startsWith(rootDir),
    },
  });
  try {
    await fsp.mkdir(cacheDir, { recursive: true });
    const oldPaths: string[] = [];
    for (const suffix of suffixes) {
      const oldPath = path.join(cacheDir, `${oldUuid}_${suffix}`);
      const newPath = path.join(cacheDir, `${newUuid}_${suffix}`);
      const oldContent = `old:${suffix}`;
      await fsp.writeFile(oldPath, oldContent);
      await fsp.writeFile(newPath, `new:${suffix}`);
      const sameTime = suffix === 'model.json';
      await fsp.utimes(oldPath, sameTime ? 10 : 20, sameTime ? 10 : 20);
      await fsp.utimes(newPath, sameTime ? 10 : 30, sameTime ? 10 : 30);
      oldPaths.push(oldPath);
    }
    const canonicalFiles = [
      'content_list_v2.json', 'content_list.json', 'middle.json', 'layout.json',
      'full.md', 'paper_reader_manifest.json', 'pdfjs_repair_patch.json', 'origin.pdf',
    ];
    for (const name of canonicalFiles) await fsp.writeFile(path.join(cacheDir, name), `keep:${name}`);
    for (const name of ['images', 'translations', 'summaries', 'parse-edits']) {
      await fsp.mkdir(path.join(cacheDir, name));
      await fsp.writeFile(path.join(cacheDir, name, 'keep.txt'), name);
    }

    const preview = await commands.prune_mineru_cache_orphans({ rootDir, dryRun: true });
    assert.equal(preview.scannedDirs, 1);
    assert.equal(preview.affectedDirs, 1);
    assert.equal(preview.orphanCount, suffixes.length);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.freedBytes, 0);
    assert.equal(
      preview.reclaimableBytes,
      (await Promise.all(oldPaths.map((filePath) => fsp.stat(filePath)))).reduce((sum, stat) => sum + stat.size, 0),
    );
    for (const filePath of oldPaths) assert.ok(await fsp.stat(filePath), 'dry run leaves every candidate in place');

    const cleaned = await commands.prune_mineru_cache_orphans({ rootDir, dryRun: false });
    assert.equal(cleaned.orphanCount, suffixes.length);
    assert.equal(cleaned.deletedCount, suffixes.length);
    assert.equal(cleaned.failedCount, 0);
    assert.equal(cleaned.freedBytes, cleaned.reclaimableBytes);
    for (const filePath of oldPaths) assert.equal(await fsp.stat(filePath).catch(() => null), null);
    for (const suffix of suffixes) {
      assert.ok(await fsp.stat(path.join(cacheDir, `${newUuid}_${suffix}`)), `newest ${suffix} remains`);
    }
    for (const name of canonicalFiles) assert.ok(await fsp.stat(path.join(cacheDir, name)), `${name} remains untouched`);
    for (const name of ['images', 'translations', 'summaries', 'parse-edits']) {
      assert.ok(await fsp.stat(path.join(cacheDir, name, 'keep.txt')), `${name} remains untouched`);
    }

    const secondRun = await commands.prune_mineru_cache_orphans({ rootDir, dryRun: false });
    assert.equal(secondRun.orphanCount, 0);
    assert.equal(secondRun.deletedCount, 0);
    assert.equal(secondRun.freedBytes, 0);
  } finally {
    await fsp.rm(rootDir, { recursive: true, force: true });
  }
});
