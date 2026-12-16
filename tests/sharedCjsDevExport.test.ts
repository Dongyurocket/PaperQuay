import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

import {
  isSharedCjsModuleId,
  transformSharedCjsForDev,
} from '../vite.sharedCjs.ts';

const require = createRequire(import.meta.url);
const srcDir = path.resolve('src');
const sharedDir = path.resolve('src', 'shared');

const sharedCjsFiles = readdirSync(sharedDir).filter((name) => name.endsWith('.cjs')).sort();

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function findBareRequireCalls(code: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const hits: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'require') {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(
          `${fileName}:${pos.line + 1}:${pos.character + 1} ${code.slice(node.getStart(sf), Math.min(node.getEnd(), node.getStart(sf) + 60))}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

function collectStaticallyReferencedSharedCjs(rootDir: string): string[] {
  const referenced = new Set<string>();

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(fullPath) === sharedDir) {
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (!/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) {
        continue;
      }
      const source = readFileSync(fullPath, 'utf8');
      const scriptKind = entry.name.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : entry.name.endsWith('.jsx')
          ? ts.ScriptKind.JSX
          : entry.name.endsWith('.ts') || entry.name.endsWith('.mts') || entry.name.endsWith('.cts')
            ? ts.ScriptKind.TS
            : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(fullPath, source, ts.ScriptTarget.Latest, true, scriptKind);
      for (const stmt of sf.statements) {
        let specifier: string | null = null;
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          specifier = stmt.moduleSpecifier.text;
        } else if (
          ts.isExportDeclaration(stmt) &&
          stmt.moduleSpecifier &&
          ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          specifier = stmt.moduleSpecifier.text;
        }
        if (!specifier || !specifier.endsWith('.cjs')) {
          continue;
        }
        const resolved = path.resolve(path.dirname(fullPath), specifier);
        if (path.dirname(resolved) === sharedDir) {
          referenced.add(path.basename(resolved));
        }
      }
    }
  };

  walk(rootDir);
  return [...referenced].sort();
}

function rewriteTransformedImportsForTempEsm(code: string, fileName: string): string {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    let rewritten: string;
    if (spec.startsWith('./') && spec.endsWith('.cjs')) {
      rewritten = `${spec.slice(0, -4)}.mjs`;
    } else if (!spec.startsWith('.') && !spec.startsWith('/')) {
      rewritten = import.meta.resolve(spec);
    } else {
      continue;
    }
    edits.push({
      start: stmt.moduleSpecifier.getStart(sf),
      end: stmt.moduleSpecifier.getEnd(),
      text: JSON.stringify(rewritten),
    });
  }

  let output = code;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  }
  return output;
}

test('every shared CJS module (including all src/-referenced modules) gets clean ESM exports and zero bare require()', () => {
  assert.ok(sharedCjsFiles.length > 0, 'expected at least one src/shared/*.cjs module');

  const referencedBySrc = collectStaticallyReferencedSharedCjs(srcDir);
  assert.ok(referencedBySrc.includes('qaResearchSkills.cjs'), 'src/ should statically reference qaResearchSkills.cjs');
  assert.ok(referencedBySrc.includes('ragQueryUtils.cjs'), 'src/ should statically reference ragQueryUtils.cjs');
  for (const referencedFile of referencedBySrc) {
    assert.ok(sharedCjsFiles.includes(referencedFile), `referenced shared CJS ${referencedFile} must exist`);
  }

  for (const fileName of sharedCjsFiles) {
    const filePath = path.join(sharedDir, fileName);
    const source = readFileSync(filePath, 'utf8');
    const id = `${filePath.replace(/\\/g, '/')}?import`;

    assert.equal(isSharedCjsModuleId(id), true, `${fileName} should be recognized as a shared CJS module`);

    const transformed = transformSharedCjsForDev(source, id);
    assert.ok(transformed, `${fileName} should be transformed in dev`);
    assert.equal(transformed.includes('module.exports'), false, `${fileName} must not leak module.exports`);
    assert.match(transformed, /export \{ /, `${fileName} should emit explicit ESM exports`);
    assert.deepEqual(
      findBareRequireCalls(transformed, fileName),
      [],
      `${fileName} must not leave bare require() calls after dev transform`,
    );

    const expectedNames = Object.keys(require(filePath)).sort();
    const match = /export \{ ([^}]+) \};/.exec(transformed);
    const actualNames = (match?.[1] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .sort();
    assert.deepEqual(actualNames, expectedNames, `${fileName} export list must match module.exports`);
  }

  const qaResearchTransformed = transformSharedCjsForDev(
    readFileSync(path.join(sharedDir, 'qaResearchSkills.cjs'), 'utf8'),
    path.join(sharedDir, 'qaResearchSkills.cjs').replace(/\\/g, '/'),
  );
  assert.match(qaResearchTransformed ?? '', /import \{ estimateTextTokens \} from '\.\/qaTokenEstimate\.cjs';/);
  assert.match(qaResearchTransformed ?? '', /import yaml from 'js-yaml';/);

  const ragQueryTransformed = transformSharedCjsForDev(
    readFileSync(path.join(sharedDir, 'ragQueryUtils.cjs'), 'utf8'),
    path.join(sharedDir, 'ragQueryUtils.cjs').replace(/\\/g, '/'),
  );
  assert.match(
    ragQueryTransformed ?? '',
    /import \{ LIGATURES, foldMathAlphanumerics, repairClosedLigatureFDrop, restoreTruncatedMathAlphanumerics, tightenInlineCompoundHyphens \} from '\.\/typographyNormalize\.cjs';/,
  );

  const mapReduceTransformed = transformSharedCjsForDev(
    readFileSync(path.join(sharedDir, 'qaSynthesisMapReduce.cjs'), 'utf8'),
    path.join(sharedDir, 'qaSynthesisMapReduce.cjs').replace(/\\/g, '/'),
  );
  assert.match(mapReduceTransformed ?? '', /import \{ estimateTextTokens \} from '\.\/qaTokenEstimate\.cjs';/);
});

test('all transformed shared CJS modules parse and execute as real ESM without a require global', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'paperquay-shared-cjs-esm-'));

  try {
    for (const fileName of sharedCjsFiles) {
      const filePath = path.join(sharedDir, fileName);
      const source = readFileSync(filePath, 'utf8');
      const transformed = transformSharedCjsForDev(source, filePath.replace(/\\/g, '/'));
      assert.ok(transformed, `${fileName} should transform`);
      const runnableEsm = rewriteTransformedImportsForTempEsm(transformed, fileName);
      writeFileSync(path.join(tempDir, `${fileName.slice(0, -4)}.mjs`), runnableEsm, 'utf8');
    }

    const loadedModules = new Map<string, Record<string, any>>();
    for (const fileName of sharedCjsFiles) {
      const mjsPath = path.join(tempDir, `${fileName.slice(0, -4)}.mjs`);
      const esmModule = (await import(pathToFileURL(mjsPath).href)) as Record<string, any>;
      const expectedNames = Object.keys(require(path.join(sharedDir, fileName))).sort();
      assert.deepEqual(
        Object.keys(esmModule).sort(),
        expectedNames,
        `${fileName} runtime ESM exports must match CJS module.exports`,
      );
      loadedModules.set(fileName, esmModule);
    }

    // 实际调用依赖 require(...) 转译结果的导出函数，确保链接与运行期均无 ReferenceError。
    const qaResearchSkills = loadedModules.get('qaResearchSkills.cjs');
    assert.ok(qaResearchSkills);
    const yamlImport = qaResearchSkills.parseCustomResearchSkillsImport(
      [
        '- id: custom-smoke',
        '  command: /smoke',
        '  label: 冒烟技能',
        '  promptDelta: Verify transformed js-yaml and qaTokenEstimate imports.',
        '  allowedScopes: [current]',
      ].join('\n'),
    );
    assert.equal(yamlImport.ok, true);
    assert.equal(yamlImport.format, 'yaml');
    assert.equal(yamlImport.skills.length, 1);
    const yamlExport = qaResearchSkills.serializeCustomResearchSkillsExport(yamlImport.skills, 'yaml');
    assert.match(yamlExport, /custom-smoke/);

    const ragQueryUtils = loadedModules.get('ragQueryUtils.cjs');
    assert.ok(ragQueryUtils);
    const normalized = ragQueryUtils.stripRagQueryTemplateNoise('ﬁle check');
    assert.equal(normalized.question, 'file check');

    const qaSynthesisMapReduce = loadedModules.get('qaSynthesisMapReduce.cjs');
    assert.ok(qaSynthesisMapReduce);
    const grouped = qaSynthesisMapReduce.groupSynthesisSourcesByPaper([
      { paperId: 'p1', sourceId: 'S1', paperTitle: 'Paper 1', text: 'Sample evidence text.' },
    ]);
    assert.equal(grouped.batches.length, 1);
    assert.equal(grouped.groups.length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('transformSharedCjsForDev handles require() syntax variants and rejects untransformed require()', () => {
  const id = 'C:/repo/src/shared/sample.cjs';

  // const / let / var、单双引号、可选分号、可选 .cjs 扩展名
  const basic = transformSharedCjsForDev(
    [
      "const a = require('pkg-a');",
      'let b = require("./local.cjs")',
      "var c = require('./no-ext')",
      'module.exports = { a, b, c };',
    ].join('\n'),
    id,
  );
  assert.equal(
    basic,
    [
      "import a from 'pkg-a';",
      "import b from './local.cjs';",
      "import c from './no-ext';",
      'export { a, b, c };',
      '',
    ].join('\n'),
  );

  // 多行解构、尾逗号、注释、重命名与默认值（含临时变量冲突规避）
  const destructured = transformSharedCjsForDev(
    [
      'const __pqSharedImport_0 = 99;',
      'const {',
      '  // inline comment',
      '  alpha,',
      '  beta: localBeta,',
      '  gamma = 42,',
      '  delta: localDelta = fallbackValue,',
      "} = require('./deps.cjs');",
      'module.exports = { alpha, localBeta, gamma, localDelta, __pqSharedImport_0 };',
    ].join('\n'),
    id,
  );
  assert.equal(
    destructured,
    [
      'const __pqSharedImport_0 = 99;',
      "import { alpha, beta as localBeta, gamma as __pqSharedImport_1, delta as __pqSharedImport_2 } from './deps.cjs';",
      'const gamma = __pqSharedImport_1 === undefined ? (42) : __pqSharedImport_1;',
      'const localDelta = __pqSharedImport_2 === undefined ? (fallbackValue) : __pqSharedImport_2;',
      'export { alpha, localBeta, gamma, localDelta, __pqSharedImport_0 };',
      '',
    ].join('\n'),
  );

  // 同语句多声明器（含混合非 require 声明）
  const multiDecl = transformSharedCjsForDev(
    [
      "const a = require('pkg-a'), { b: renamedB } = require('./b.cjs'), n = 1;",
      'module.exports = { a, renamedB, n };',
    ].join('\n'),
    id,
  );
  assert.equal(
    multiDecl,
    [
      "import a from 'pkg-a';",
      "import { b as renamedB } from './b.cjs';",
      'const n = 1;',
      'export { a, renamedB, n };',
      '',
    ].join('\n'),
  );

  // 注释、字符串、模板字面量、正则与成员方法调用中的 require 不应误报
  const nonBareRequires = transformSharedCjsForDev(
    [
      "// require('in-line-comment')",
      "/* require('in-block-comment') */",
      "const s1 = \"require('in-double-string')\";",
      'const s2 = `require("in-template")`;',
      'const re = /require\\s*\\(|require\\(/i;',
      "function callMethod(obj) { return obj.require('ok'); }",
      'module.exports = { s1, s2, re, callMethod };',
    ].join('\n'),
    id,
  );
  assert.ok(nonBareRequires);
  assert.deepEqual(findBareRequireCalls(nonBareRequires, id), []);

  // 无法静态转译的裸 require( 必须 fail fast 并指明文件路径
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "function lazy() { return require('./late.cjs'); }\nmodule.exports = { lazy };\n",
        id,
      ),
    /C:\/repo\/src\/shared\/sample\.cjs.*Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "if (true) { const x = require('./cond.cjs'); }\nconst ok = 1;\nmodule.exports = { ok };\n",
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        'const x = require(dynamicPath);\nmodule.exports = { x };\n',
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const x = require('./a.cjs').foo;\nmodule.exports = { x };\n",
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const x = `${require('./a.cjs')}`;\nmodule.exports = { x };\n",
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const x = (require)('./a.cjs');\nmodule.exports = { x };\n",
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const x = require?.('./a.cjs');\nmodule.exports = { x };\n",
        id,
      ),
    /Untransformed require\(\)/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const { a, ...rest } = require('./a.cjs');\nmodule.exports = { a, rest };\n",
        id,
      ),
    /Rest element/,
  );
  assert.throws(
    () =>
      transformSharedCjsForDev(
        "const [a] = require('./a.cjs');\nmodule.exports = { a };\n",
        id,
      ),
    /Unsupported require/,
  );
});

test('non-shared modules and unsupported export styles are left alone or rejected', () => {
  assert.equal(isSharedCjsModuleId('C:/repo/src/features/reader/readerRag.ts'), false);
  assert.equal(
    transformSharedCjsForDev('module.exports = { a };', 'C:/repo/src/features/a.cjs'),
    null,
  );
  assert.throws(
    () => transformSharedCjsForDev('exports.a = 1;', 'C:/repo/src/shared/a.cjs'),
    /module\.exports/,
  );
  // 别名的 `local: exported` 形式必须生成正确的 as 语法，而不是把冒号两侧都当名字。
  assert.equal(
    transformSharedCjsForDev(
      'function parse() {}\nmodule.exports = { parse: parseMarkdown };\n',
      'C:/repo/src/shared/alias.cjs',
    ),
    'function parse() {}\nexport { parse as parseMarkdown };\n',
  );
  assert.throws(
    () => transformSharedCjsForDev('module.exports = { "quoted": 1 };', 'C:/repo/src/shared/quoted.cjs'),
    /Unsupported export entry/,
  );
});

test('Vite dev server serves every shared CJS module as pure ESM without bare require()', async () => {
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: path.resolve('vite.config.ts'),
    server: { middlewareMode: true },
    logLevel: 'silent',
  });

  try {
    for (const fileName of sharedCjsFiles) {
      const result = await server.transformRequest(`/src/shared/${fileName}`);
      const code = result?.code ?? '';
      assert.ok(code, `${fileName} should produce transformed code`);
      assert.equal(code.includes('module.exports'), false, `${fileName} must not leak module.exports`);
      assert.match(code, /export \{/, `${fileName} should expose ESM exports in dev`);
      assert.deepEqual(
        findBareRequireCalls(code, fileName),
        [],
        `${fileName} served by Vite dev must not contain bare require() calls`,
      );
    }

    const qaSkillsRes = await server.transformRequest('/src/shared/qaResearchSkills.cjs');
    const qaSkillsCode = qaSkillsRes?.code ?? '';
    assert.match(qaSkillsCode, /import \{ estimateTextTokens \} from "\/src\/shared\/qaTokenEstimate\.cjs/);
    assert.match(qaSkillsCode, /import yaml from "\/node_modules\/.*js-yaml/);

    const ragQueryRes = await server.transformRequest('/src/shared/ragQueryUtils.cjs');
    const ragQueryCode = ragQueryRes?.code ?? '';
    assert.match(
      ragQueryCode,
      /import \{ LIGATURES, foldMathAlphanumerics, repairClosedLigatureFDrop, restoreTruncatedMathAlphanumerics, tightenInlineCompoundHyphens \} from "\/src\/shared\/typographyNormalize\.cjs/,
    );

    const mapReduceRes = await server.transformRequest('/src/shared/qaSynthesisMapReduce.cjs');
    const mapReduceCode = mapReduceRes?.code ?? '';
    assert.match(mapReduceCode, /import \{ estimateTextTokens \} from "\/src\/shared\/qaTokenEstimate\.cjs/);
  } finally {
    await server.close();
  }
});
