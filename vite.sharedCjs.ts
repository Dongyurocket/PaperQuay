import ts from 'typescript';

/**
 * Vite dev 转换：`src/shared/*.cjs` 同时被 Electron（CommonJS）和渲染层（ESM）引用。
 * 生产构建里 Rollup/Rolldown 能处理 CJS 互操作，但 dev server 会原样返回 CJS 源码，
 * 浏览器会报 `ReferenceError: require is not defined` 或 “does not provide an export named ...”。
 *
 * 这里做三件事：
 * 1. 将顶层静态 `const/let/var x = require('spec')` 与解构 `const/let/var { a, b: c } = require('spec')`
 *    （含多行、尾逗号、重命名与默认值）转译为标准 ESM `import`。
 * 2. 把末尾的 `module.exports = { a, b };` 替换成显式 `export { a, b };`。
 * 3. 转译后通过 AST 检查若源码仍残留非注释/非字符串/非正则的裸 `require(`，立即抛出构建期错误（fail fast）。
 */

const SHARED_CJS_ID_PATTERN = /\/src\/shared\/[^/]+\.cjs$/;
const MODULE_EXPORTS_PATTERN = /module\.exports\s*=\s*\{([\s\S]*?)\};?\s*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function extractStaticRequireSpecifier(expr: ts.Expression | undefined): string | null {
  if (!expr || !ts.isCallExpression(expr) || expr.questionDotToken) {
    return null;
  }
  if (!ts.isIdentifier(expr.expression) || expr.expression.text !== 'require') {
    return null;
  }
  if (expr.arguments.length !== 1) {
    return null;
  }
  const arg = expr.arguments[0];
  if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
    return null;
  }
  return arg.text;
}

function formatModuleSpecifier(specifier: string): string {
  if (
    !specifier.includes("'") &&
    !specifier.includes('\\') &&
    !specifier.includes('\n') &&
    !specifier.includes('\r')
  ) {
    return `'${specifier}'`;
  }
  return JSON.stringify(specifier);
}

function collectIdentifiers(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      names.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

function getDeclarationKeyword(list: ts.VariableDeclarationList): 'const' | 'let' | 'var' {
  if ((list.flags & ts.NodeFlags.Const) !== 0) {
    return 'const';
  }
  if ((list.flags & ts.NodeFlags.Let) !== 0) {
    return 'let';
  }
  return 'var';
}

function transformTopLevelRequires(code: string, id: string): string {
  const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const usedIdentifiers = collectIdentifiers(sourceFile);
  let tempCounter = 0;

  const allocateTempIdentifier = (): string => {
    while (true) {
      const candidate = `__pqSharedImport_${tempCounter}`;
      tempCounter += 1;
      if (!usedIdentifiers.has(candidate)) {
        usedIdentifiers.add(candidate);
        return candidate;
      }
    }
  };

  const edits: TextEdit[] = [];

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }

    const declKeyword = getDeclarationKeyword(stmt.declarationList);
    const declarations = stmt.declarationList.declarations;
    let hasStaticRequire = false;
    const outputLines: string[] = [];
    const preservedDeclarations: string[] = [];

    for (const decl of declarations) {
      const specifier = extractStaticRequireSpecifier(decl.initializer);
      if (specifier === null) {
        preservedDeclarations.push(code.slice(decl.getStart(sourceFile), decl.getEnd()));
        continue;
      }

      if (!specifier.trim()) {
        throw new Error(
          `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
            'Empty require() module specifier is not supported.',
        );
      }

      hasStaticRequire = true;
      const formattedSpec = formatModuleSpecifier(specifier);

      if (ts.isIdentifier(decl.name)) {
        outputLines.push(`import ${decl.name.text} from ${formattedSpec};`);
        continue;
      }

      if (ts.isObjectBindingPattern(decl.name)) {
        const importSpecifiers: string[] = [];
        const fallbackDeclarations: string[] = [];

        for (const element of decl.name.elements) {
          if (element.dotDotDotToken) {
            throw new Error(
              `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
                `Rest element in require(${formattedSpec}) destructuring is not supported.`,
            );
          }

          let importedName: string;
          if (element.propertyName) {
            if (!ts.isIdentifier(element.propertyName)) {
              throw new Error(
                `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
                  `Unsupported destructuring property "${code.slice(element.propertyName.getStart(sourceFile), element.propertyName.getEnd())}" in require(${formattedSpec}).`,
              );
            }
            importedName = element.propertyName.text;
          } else if (ts.isIdentifier(element.name)) {
            importedName = element.name.text;
          } else {
            throw new Error(
              `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
                `Unsupported destructuring entry in require(${formattedSpec}).`,
            );
          }

          if (!IDENTIFIER_PATTERN.test(importedName)) {
            throw new Error(
              `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
                `Unsupported import identifier "${importedName}" in require(${formattedSpec}).`,
            );
          }

          if (ts.isIdentifier(element.name) && !element.initializer) {
            const localName = element.name.text;
            importSpecifiers.push(
              importedName === localName ? importedName : `${importedName} as ${localName}`,
            );
          } else {
            const tempName = allocateTempIdentifier();
            importSpecifiers.push(`${importedName} as ${tempName}`);
            const targetPattern = code.slice(element.name.getStart(sourceFile), element.name.getEnd());
            if (element.initializer) {
              const defaultExpr = code.slice(
                element.initializer.getStart(sourceFile),
                element.initializer.getEnd(),
              );
              fallbackDeclarations.push(
                `${declKeyword} ${targetPattern} = ${tempName} === undefined ? (${defaultExpr}) : ${tempName};`,
              );
            } else {
              fallbackDeclarations.push(`${declKeyword} ${targetPattern} = ${tempName};`);
            }
          }
        }

        if (importSpecifiers.length === 0) {
          outputLines.push(`import ${formattedSpec};`);
        } else {
          outputLines.push(`import { ${importSpecifiers.join(', ')} } from ${formattedSpec};`);
          outputLines.push(...fallbackDeclarations);
        }
        continue;
      }

      throw new Error(
        `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
          `Unsupported require(${formattedSpec}) binding pattern "${code.slice(decl.name.getStart(sourceFile), decl.name.getEnd())}".`,
      );
    }

    if (!hasStaticRequire) {
      continue;
    }

    if (preservedDeclarations.length > 0) {
      outputLines.push(`${declKeyword} ${preservedDeclarations.join(', ')};`);
    }

    edits.push({
      start: stmt.getStart(sourceFile),
      end: stmt.getEnd(),
      text: outputLines.join('\n'),
    });
  }

  if (edits.length === 0) {
    return code;
  }

  let transformed = code;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i];
    transformed = `${transformed.slice(0, edit.start)}${edit.text}${transformed.slice(edit.end)}`;
  }
  return transformed;
}

function findRemainingBareRequire(
  code: string,
  id: string,
): { line: number; column: number; snippet: string } | null {
  const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found: { line: number; column: number; snippet: string } | null = null;

  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'require') {
        const start = node.getStart(sourceFile);
        const pos = sourceFile.getLineAndCharacterOfPosition(start);
        const snippet = code.slice(start, Math.min(node.getEnd(), start + 80));
        found = { line: pos.line + 1, column: pos.character + 1, snippet };
        return;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
}

export function isSharedCjsModuleId(id: string): boolean {
  return SHARED_CJS_ID_PATTERN.test(id.split('?')[0].replace(/\\/g, '/'));
}

export function transformSharedCjsForDev(code: string, id: string): string | null {
  if (!isSharedCjsModuleId(id)) {
    return null;
  }

  const match = MODULE_EXPORTS_PATTERN.exec(code);

  if (!match) {
    throw new Error(
      `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
        'Expected a trailing `module.exports = { ... };` statement.',
    );
  }

  // 逐项解析：支持 `name` 与 `local: exported` 两种写法。
  const exportSpecifiers = match[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [left, right, ...rest] = entry.split(':').map((part) => part.trim());

      if (rest.length > 0) {
        throw new Error(
          `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
            `Unsupported export entry "${entry}".`,
        );
      }

      const local = left;
      const exported = right ?? left;

      if (!IDENTIFIER_PATTERN.test(local) || !IDENTIFIER_PATTERN.test(exported)) {
        throw new Error(
          `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
            `Unsupported export entry "${entry}".`,
        );
      }

      return local === exported ? local : `${local} as ${exported}`;
    });

  if (exportSpecifiers.length === 0) {
    throw new Error(
      `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
        'Only plain identifier exports are supported.',
    );
  }

  const transformedBody = transformTopLevelRequires(code.slice(0, match.index), id);
  const transformed = `${transformedBody}export { ${exportSpecifiers.join(', ')} };\n`;

  const remainingRequire = findRemainingBareRequire(transformed, id);
  if (remainingRequire) {
    throw new Error(
      `Cannot convert shared CJS module to ESM for dev: ${id}. ` +
        `Untransformed require() call remains at line ${remainingRequire.line}, column ${remainingRequire.column}: ${remainingRequire.snippet}`,
    );
  }

  return transformed;
}
