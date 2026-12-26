'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Single source of truth for every living document carrying the release version.
 * Used both by `scripts/bump-version.cjs` (sync / --check) and `scripts/mcp-doctor.cjs --ci`.
 */
const LIVING_DOC_VERSION_RULES = Object.freeze([
  {
    file: 'README.md',
    description: 'README version badge',
    extract: /(version-v)([0-9]+\.[0-9]+\.[0-9]+)(-[0-9a-f]{6}\b)/i,
    replaceAll: [
      { pattern: /(version-v)[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-f]{6}\b)/gi, make: (v) => `$1${v}$2` },
      { pattern: /(alt="Version v)[0-9]+\.[0-9]+\.[0-9]+(")/g, make: (v) => `$1${v}$2` },
    ],
  },
  {
    file: 'README_EN.md',
    description: 'README_EN version badge',
    extract: /(version-v)([0-9]+\.[0-9]+\.[0-9]+)(-[0-9a-f]{6}\b)/i,
    replaceAll: [
      { pattern: /(version-v)[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-f]{6}\b)/gi, make: (v) => `$1${v}$2` },
      { pattern: /(alt="Version v)[0-9]+\.[0-9]+\.[0-9]+(")/g, make: (v) => `$1${v}$2` },
    ],
  },
  {
    file: 'docs/MCP_AGENT_INTEGRATION.md',
    description: 'MCP integration guide header',
    extract: /(适用版本：v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/,
    replaceAll: [
      { pattern: /(适用版本：v)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?/g, make: (v) => `$1${v}` },
    ],
  },
  {
    file: 'docs/USER_MANUAL.zh-CN.md',
    description: 'User manual header',
    extract: /(适用版本：\*\*v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\*\*/,
    replaceAll: [
      { pattern: /(适用版本：\*\*v)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(\*\*)/g, make: (v) => `$1${v}$2` },
    ],
    datePattern: /(更新日期：)\d{4}-\d{2}-\d{2}/,
    dateReplace: (d) => `$1${d}`,
  },
  {
    file: 'docs/architecture/README.md',
    description: 'Architecture README baseline',
    extract: /(核对基线：`)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/,
    replaceAll: [
      { pattern: /(核对基线：`)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(`)/g, make: (v) => `$1${v}$2` },
    ],
    datePattern: /(核对基线：`[^`]+`，)\d{4}-\d{2}-\d{2}/,
    dateReplace: (d) => `$1${d}`,
  },
  {
    file: 'docs/architecture/mcp-agent-flow.md',
    description: 'MCP architecture flow baseline',
    extract: /(核对基线：`)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/,
    replaceAll: [
      { pattern: /(核对基线：`)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(`)/g, make: (v) => `$1${v}$2` },
    ],
    datePattern: /(核对基线：`[^`]+`，)\d{4}-\d{2}-\d{2}/,
    dateReplace: (d) => `$1${d}`,
  },
  {
    file: 'docs/architecture/sidebar-qa-flow.md',
    description: 'Sidebar Q&A flow baseline',
    extract: /(核对基线：`)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/,
    replaceAll: [
      { pattern: /(核对基线：`)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(`)/g, make: (v) => `$1${v}$2` },
    ],
    datePattern: /(核对基线：`[^`]+`，)\d{4}-\d{2}-\d{2}/,
    dateReplace: (d) => `$1${d}`,
  },
  {
    file: 'docs/ui-design-system.md',
    description: 'UI design system header',
    extract: /(适用版本：v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/,
    replaceAll: [
      { pattern: /(适用版本：v)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?/g, make: (v) => `$1${v}` },
    ],
    datePattern: /(适用版本：v[^\s（(]+[（(])\d{4}-\d{2}-\d{2}([）)])/,
    dateReplace: (d) => `$1${d}$2`,
  },
]);

/**
 * @param {string} root
 * @param {string} [expectedVersion]
 * @returns {{ expectedVersion: string, ok: boolean, problems: string[], checkedFiles: string[] }}
 */
function checkVersionConsistency(root = REPO_ROOT, expectedVersion = '') {
  const resolvedRoot = path.resolve(root);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const target = expectedVersion || String(pkg.version || '').trim();
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const checkedFiles = ['package.json'];

  if (!SEMVER_RE.test(target)) {
    problems.push(`package.json version "${target}" is not valid semver`);
  }

  const lockPath = path.join(resolvedRoot, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    checkedFiles.push('package-lock.json');
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (lock.version !== target) {
        problems.push(`package-lock.json version is "${lock.version}" (expected "${target}")`);
      }
      if (lock.packages && lock.packages[''] && lock.packages[''].version !== target) {
        problems.push(`package-lock.json packages[""].version is "${lock.packages[''].version}" (expected "${target}")`);
      }
    } catch (error) {
      problems.push(`package-lock.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    problems.push('package-lock.json missing');
  }

  const changelogPath = path.join(resolvedRoot, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath)) {
    checkedFiles.push('CHANGELOG.md');
    const changelog = fs.readFileSync(changelogPath, 'utf8');
    const match = changelog.match(/^## \[([^\]]+)\]/m);
    if (!match) {
      problems.push('CHANGELOG.md missing top "## [x.y.z]" release heading');
    } else if (match[1] !== target) {
      problems.push(`CHANGELOG.md top heading is [${match[1]}] (expected [${target}])`);
    }
  } else {
    problems.push('CHANGELOG.md missing');
  }

  for (const rule of LIVING_DOC_VERSION_RULES) {
    const filePath = path.join(resolvedRoot, rule.file);
    checkedFiles.push(rule.file);
    if (!fs.existsSync(filePath)) {
      problems.push(`${rule.file} missing`);
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(rule.extract);
    if (!match) {
      problems.push(`${rule.file} missing expected version header (${rule.description})`);
      continue;
    }
    if (match[2] !== target) {
      problems.push(`${rule.file} has v${match[2]} (expected v${target}); run "node scripts/bump-version.cjs ${target}"`);
    }
    if (rule.file === 'README.md' || rule.file === 'README_EN.md') {
      const altMatch = content.match(/alt="Version v([^"]+)"/);
      if (!altMatch || altMatch[1] !== target) {
        problems.push(`${rule.file} badge alt text is v${altMatch ? altMatch[1] : 'missing'} (expected v${target})`);
      }
    }
  }

  return {
    expectedVersion: target,
    ok: problems.length === 0,
    problems,
    checkedFiles,
  };
}

/**
 * Update package.json, package-lock.json, and all living doc version headers idempotently.
 * Note: CHANGELOG.md release notes remain human-authored and are checked rather than fabricated.
 * @param {string} targetVersion
 * @param {{ root?: string, date?: string, dryRun?: boolean }} [options]
 */
function bumpVersion(targetVersion, { root = REPO_ROOT, date = '', dryRun = false } = {}) {
  const version = String(targetVersion || '').trim().replace(/^v/, '');
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semver version "${targetVersion}". Expected e.g. 0.6.16`);
  }
  if (date && !ISO_DATE_RE.test(date)) {
    throw new Error(`Invalid --date "${date}". Expected YYYY-MM-DD`);
  }
  const resolvedRoot = path.resolve(root);
  /** @type {Array<{ file: string, changed: boolean }>} */
  const results = [];

  const updateTextFile = (relativePath, transform) => {
    const fullPath = path.join(resolvedRoot, relativePath);
    const original = fs.readFileSync(fullPath, 'utf8');
    const updated = transform(original);
    const changed = updated !== original;
    if (changed && !dryRun) {
      fs.writeFileSync(fullPath, updated, 'utf8');
    }
    results.push({ file: relativePath, changed });
  };

  updateTextFile('package.json', (raw) =>
    raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`));

  const lockPath = path.join(resolvedRoot, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    updateTextFile('package-lock.json', (raw) => {
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const parsed = JSON.parse(raw);
      parsed.version = version;
      if (parsed.packages && parsed.packages['']) {
        parsed.packages[''].version = version;
      }
      return `${JSON.stringify(parsed, null, 2).replace(/\n/g, eol)}${eol}`;
    });
  }

  for (const rule of LIVING_DOC_VERSION_RULES) {
    const fullPath = path.join(resolvedRoot, rule.file);
    if (!fs.existsSync(fullPath)) continue;
    updateTextFile(rule.file, (raw) => {
      let next = raw;
      for (const item of rule.replaceAll) {
        next = next.replace(item.pattern, item.make(version));
      }
      if (date && rule.datePattern && rule.dateReplace) {
        next = next.replace(rule.datePattern, rule.dateReplace(date));
      }
      return next;
    });
  }

  return { version, date: date || null, dryRun, results };
}

function parseArgs(argv) {
  let check = false;
  let dryRun = false;
  let date = '';
  let version = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') check = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--date') date = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') {
      return { help: true, check, dryRun, date, version };
    } else if (!arg.startsWith('-') && !version) {
      version = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { help: false, check, dryRun, date, version };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.check && !args.version)) {
    console.log([
      'Usage:',
      '  node scripts/bump-version.cjs --check',
      '  node scripts/bump-version.cjs <x.y.z> [--date YYYY-MM-DD] [--dry-run]',
    ].join('\n'));
    process.exit(args.help ? 0 : 1);
  }
  if (args.check) {
    const report = checkVersionConsistency(REPO_ROOT);
    if (!report.ok) {
      console.error(`Version consistency check FAILED (target v${report.expectedVersion}):`);
      for (const problem of report.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    console.log(`Version consistency check PASSED (v${report.expectedVersion}, ${report.checkedFiles.length} files).`);
    return;
  }
  const outcome = bumpVersion(args.version, { root: REPO_ROOT, date: args.date, dryRun: args.dryRun });
  const changed = outcome.results.filter((entry) => entry.changed).map((entry) => entry.file);
  const mode = args.dryRun ? 'DRY RUN' : 'UPDATED';
  console.log(`[${mode}] target v${outcome.version}${outcome.date ? ` (${outcome.date})` : ''}: ${changed.length}/${outcome.results.length} file(s) changed.`);
  for (const file of changed) console.log(`  - ${file}`);
  console.log('Reminder: run "npm run skills:check". Use "npm run skills:sync" to refresh installed skills and version metadata when requested.');
  console.log('Reminder: add the matching "## [' + outcome.version + ']" section to CHANGELOG.md and run "npm run mcp:bundle && node scripts/mcp-doctor.cjs --ci".');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

module.exports = {
  LIVING_DOC_VERSION_RULES,
  bumpVersion,
  checkVersionConsistency,
};
