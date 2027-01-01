'use strict';

/**
 * Warm-Process Interactive & Piped Batch REPL (`pq repl`).
 *
 * Reuses a single `PaperQuayKnowledgeService` instance across commands to avoid
 * repeated cold-start overhead while supporting:
 * - Interactive TTY mode (`node:readline`, contextual prompt, ASCII-safe banner,
 *   safe `Ctrl+C` handling, built-in `help/use/status/history/format/clear/exit`).
 * - Non-TTY piped batch mode (`--json` / `--jsonl` emits one clean NDJSON line
 *   per executed command `{ line, command, ok, exitCode, data?, error? }`;
 *   optional `--fail-fast` halts on the first non-zero exit code).
 * - Guaranteed `ownedService.close()` in `finally`.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {
  CLI_EXIT_CODES,
  createOperationError,
} = require('../core/operationCatalog.cjs');
const {
  buildUnifiedCatalog,
} = require('../core/buildUnifiedCatalog.cjs');
const {
  formatHumanError,
  sanitizeCliError,
  stripUtf8Bom,
} = require('./formatters.cjs');
const {
  stripSensitiveMineruFields,
} = require('../shared/mcpSecretGuard.cjs');
const {
  DEFAULT_SESSION_NAME,
  clearSessionPointers,
  expandSessionAliasesInTokens,
  loadCliSession,
  recordSessionHistory,
  sanitizeSessionName,
  setSessionPointer,
} = require('./sessionStore.cjs');

/** @type {ReadonlySet<string>} */
const VALID_REPL_FORMATS = new Set(['auto', 'table', 'compact', 'json', 'jsonl', 'raw']);

const REPL_BUILTINS = Object.freeze([
  { command: 'help [group] [action]', summary: 'Show REPL built-ins or command help' },
  { command: 'use <paper|note|category|matrix> <id>', summary: 'Bind active session entity (@paper/@note/@cat/@matrix)' },
  { command: 'status', summary: 'Show current session pointers, format, and last preview' },
  { command: 'history [limit]', summary: 'Show recent session command history' },
  { command: 'format <auto|table|compact|json|jsonl|raw>', summary: 'Get or switch REPL output format' },
  { command: 'clear [paper|note|category|matrix|preview|all]', summary: 'Clear active session pointers or preview' },
  { command: 'exit | quit | q', summary: 'Exit the REPL and release resources' },
]);

/**
 * Read package version without throwing if unavailable.
 * @returns {string}
 */
function readCliVersion() {
  try {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Tokenize a REPL input line with shell-like single quotes, double quotes,
 * and backslash escapes while preserving Windows paths cleanly.
 *
 * Rules:
 * - Leading `#` lines (after whitespace) and blank lines return `[]`.
 * - Single quotes `'...'` keep every character literally (including backslashes).
 * - Double quotes `"..."` interpret `\"` and `\\` and preserve other `\x` sequences
 *   (so `"C:\Users\Alice\Smith, 2024.pdf"` stays intact).
 * - Outside quotes, `\ ` / `\"` / `\'` / `\\` unescape cleanly while other `\x`
 *   sequences (such as `C:\Users\Alice\a.pdf`) stay intact.
 * - Unterminated single or double quotes throw `INVALID_ARGS`.
 *
 * @param {string} line
 * @returns {string[]}
 */
function tokenizeReplLine(line) {
  const input = String(line ?? '');
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return [];
  }

  /** @type {string[]} */
  const tokens = [];
  let current = '';
  let hasToken = false;
  /** @type {null | '\'' | '"'} */
  let quote = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (quote === '\'') {
      if (ch === '\'') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    // Unquoted context
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    if (ch === '\'' || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === ' ' || next === '\t' || next === '"' || next === '\'' || next === '\\') {
        current += next;
        hasToken = true;
        i += 1;
        continue;
      }
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw createOperationError(
      'INVALID_ARGS',
      `Unterminated ${quote === '"' ? 'double' : 'single'} quote in REPL command line.`,
      { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Locate `skills/paperquay-cli/SKILL.md` (falling back to
 * `skills/paperquay-knowledge-search/SKILL.md`) for REPL startup discovery.
 *
 * @param {string} [repoRoot]
 * @returns {string | null}
 */
function resolveSkillDocPath(repoRoot) {
  const baseRoot = typeof repoRoot === 'string' && repoRoot.trim()
    ? path.resolve(repoRoot.trim())
    : path.resolve(__dirname, '..', '..');

  const candidates = [
    path.join(baseRoot, 'skills', 'paperquay-cli', 'SKILL.md'),
    path.join(baseRoot, 'skills', 'paperquay-knowledge-search', 'SKILL.md'),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

/**
 * Strip non-ASCII characters when strict ASCII-safe rendering is required.
 * @param {string} text
 * @returns {string}
 */
function toAsciiSafe(text) {
  return String(text ?? '').replace(/[^\x20-\x7E]/g, '?');
}

/**
 * Render the REPL startup banner.
 * Uses pure ASCII without ANSI escape sequences whenever `!isTTY` or `noColor`.
 *
 * @param {{
 *   version?: string;
 *   dataDir?: string;
 *   session?: Partial<import('./sessionStore.cjs').CliSession> | null;
 *   skillPath?: string | null;
 *   isTTY?: boolean;
 *   noColor?: boolean;
 * }} [options]
 * @returns {string}
 */
function renderReplBanner(options = {}) {
  const version = String(options.version || readCliVersion());
  const dataDir = typeof options.dataDir === 'string' && options.dataDir.trim()
    ? options.dataDir.trim()
    : '(default)';
  const session = options.session || null;
  const sessionName = sanitizeSessionName(session?.sessionName || DEFAULT_SESSION_NAME);
  const activePaperId = typeof session?.activePaperId === 'string' && session.activePaperId.trim()
    ? session.activePaperId.trim()
    : '';
  const activePaperTitle = typeof session?.activePaperTitle === 'string' && session.activePaperTitle.trim()
    ? session.activePaperTitle.trim()
    : '';
  const activeNoteId = typeof session?.activeNoteId === 'string' && session.activeNoteId.trim()
    ? session.activeNoteId.trim()
    : '';
  const skillPath = typeof options.skillPath === 'string' && options.skillPath.trim()
    ? options.skillPath.trim()
    : '';

  const envNoColor = Boolean(process.env.NO_COLOR || process.env.PQ_NO_COLOR);
  const usePlainAscii = !options.isTTY || Boolean(options.noColor) || envNoColor;

  const paperSummary = activePaperId
    ? (activePaperTitle ? `${activePaperId} (${activePaperTitle})` : activePaperId)
    : '(none)';

  /** @type {string[]} */
  const rawBodyLines = [
    `PaperQuay CLI REPL v${version}`,
    `Session : ${sessionName}`,
    `DataDir : ${dataDir}`,
    `Paper   : ${paperSummary}`,
  ];
  if (activeNoteId) {
    rawBodyLines.push(`Note    : ${activeNoteId}`);
  }
  if (skillPath) {
    rawBodyLines.push(`Skill   : ${skillPath}`);
  }
  rawBodyLines.push('Type "help" for commands, "status" for session state, "exit" to quit.');

  const bodyLines = usePlainAscii
    ? rawBodyLines.map((line) => toAsciiSafe(line))
    : rawBodyLines;

  const innerWidth = Math.max(54, ...bodyLines.map((line) => line.length));
  const border = `+${'-'.repeat(innerWidth + 2)}+`;

  if (usePlainAscii) {
    const boxed = [
      border,
      ...bodyLines.map((line) => `| ${line.padEnd(innerWidth)} |`),
      border,
    ];
    return `${boxed.join('\n')}\n`;
  }

  const cyan = '\x1b[36m';
  const bold = '\x1b[1m';
  const dim = '\x1b[2m';
  const reset = '\x1b[0m';
  const boxed = [
    `${cyan}${border}${reset}`,
    ...bodyLines.map((line, index) => {
      const padded = line.padEnd(innerWidth);
      if (index === 0) return `${cyan}|${reset} ${bold}${padded}${reset} ${cyan}|${reset}`;
      if (index === bodyLines.length - 1) return `${cyan}|${reset} ${dim}${padded}${reset} ${cyan}|${reset}`;
      return `${cyan}|${reset} ${padded} ${cyan}|${reset}`;
    }),
    `${cyan}${border}${reset}`,
  ];
  return `${boxed.join('\n')}\n`;
}

/**
 * Format the contextual TTY prompt string.
 * @param {Partial<import('./sessionStore.cjs').CliSession> | null} session
 * @param {string} fallbackSessionName
 * @returns {string}
 */
function formatReplPrompt(session, fallbackSessionName) {
  const name = sanitizeSessionName(session?.sessionName || fallbackSessionName);
  const paperId = typeof session?.activePaperId === 'string' && session.activePaperId.trim()
    ? session.activePaperId.trim()
    : '';
  return paperId ? `pq [paper:${paperId} | ${name}] > ` : `pq [${name}] > `;
}

/**
 * Check whether tokens already declare a flag (exact `--flag` or `--flag=...`).
 * @param {readonly string[]} tokens
 * @param {readonly string[]} names
 * @returns {boolean}
 */
function hasAnyFlag(tokens, names) {
  for (const tok of tokens) {
    if (tok === '--') break;
    for (const name of names) {
      if (tok === name || tok.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

/**
 * Parse captured JSON/JSONL stdout from a delegated `runCli` invocation.
 *
 * @param {string} capturedStdout
 * @param {string} capturedStderr
 * @param {number} exitCode
 * @returns {{ ok: boolean; data?: unknown; error?: unknown }}
 */
function parseDelegatedOutput(capturedStdout, capturedStderr, exitCode) {
  const cleanOut = stripUtf8Bom(String(capturedStdout ?? '')).trim();
  const cleanErr = stripUtf8Bom(String(capturedStderr ?? '')).trim();
  const ok = exitCode === CLI_EXIT_CODES.OK;

  if (cleanOut) {
    // First try single JSON document (`--json` or `--raw`).
    try {
      const parsed = JSON.parse(cleanOut);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.ok === 'boolean') {
          if (parsed.ok) {
            return { ok: true, data: parsed.data };
          }
          return { ok: false, error: parsed.error || sanitizeCliError(cleanErr || 'Command failed') };
        }
      }
      return ok ? { ok: true, data: parsed } : { ok: false, error: parsed };
    } catch {}

    // Fallback: try parsing NDJSON lines (`--jsonl`).
    const lines = cleanOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1) {
      /** @type {unknown[]} */
      const events = [];
      let allJson = true;
      for (const l of lines) {
        try {
          events.push(JSON.parse(l));
        } catch {
          allJson = false;
          break;
        }
      }
      if (allJson && events.length > 0) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = /** @type {Record<string, any>} */ (events[i]);
          if (ev?.type === 'result') {
            return { ok: true, data: ev.payload?.data !== undefined ? ev.payload.data : ev.payload };
          }
          if (ev?.type === 'error') {
            return { ok: false, error: ev.payload };
          }
        }
        return ok ? { ok: true, data: events } : { ok: false, error: events[events.length - 1] };
      }
    }

    if (ok) {
      return { ok: true, data: { output: cleanOut } };
    }
  }

  if (ok) {
    return { ok: true, data: null };
  }

  return {
    ok: false,
    error: sanitizeCliError(
      createOperationError('REPL_COMMAND_FAILED', cleanErr || cleanOut || `Command exited with code ${exitCode}`, {
        exitCode,
      }),
    ),
  };
}

/**
 * Create a lightweight in-memory capture stream compatible with `runCli`.
 * @returns {{ stream: { write: (chunk: string | Buffer) => boolean; isTTY: boolean }; read: () => string }}
 */
function createCaptureStream() {
  /** @type {string[]} */
  const chunks = [];
  return {
    stream: {
      isTTY: false,
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? ''));
        return true;
      },
    },
    read() {
      return chunks.join('');
    },
  };
}

/**
 * Format a single structured NDJSON line for non-TTY piped REPL mode.
 *
 * @param {{
 *   line: number;
 *   command: string;
 *   ok: boolean;
 *   exitCode: number;
 *   data?: unknown;
 *   error?: unknown;
 * }} record
 * @returns {string}
 */
function formatPipedNdjsonRecord(record) {
  const sanitized = stripSensitiveMineruFields(record);
  return `${stripUtf8Bom(JSON.stringify(sanitized))}\n`;
}

/**
 * Format REPL built-in `help` text.
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @returns {string}
 */
function formatReplHelpText(catalog) {
  const groups = [...new Set(catalog.list().map((op) => op.cliMeta.path[0]))].sort();
  /** @type {string[]} */
  const lines = [
    'REPL Built-in Commands:',
    ...REPL_BUILTINS.map((item) => `  ${item.command.padEnd(46)} ${item.summary}`),
    '',
    'CLI Command Groups (run directly without leading "pq"):',
    `  ${groups.join(', ')}`,
    '',
    'Tip: Use @paper, @note, @cat, or @matrix anywhere after running "use <kind> <id>".',
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Format REPL `status` output for human mode.
 * @param {Record<string, any>} statusData
 * @returns {string}
 */
function formatReplStatusText(statusData) {
  const lines = [
    `Session        : ${statusData.sessionName}`,
    `DataDir        : ${statusData.dataDir || '(in-memory)'}`,
    `Format         : ${statusData.format}`,
    `AllowParallel  : ${statusData.allowParallel ? 'true' : 'false'}`,
    `Active Paper   : ${statusData.activePaperId ? `${statusData.activePaperId}${statusData.activePaperTitle ? ` (${statusData.activePaperTitle})` : ''}` : '(none)'}`,
    `Active Note    : ${statusData.activeNoteId ? `${statusData.activeNoteId}${statusData.activeNoteTitle ? ` (${statusData.activeNoteTitle})` : ''}` : '(none)'}`,
    `Active Category: ${statusData.activeCategoryId || '(none)'}`,
    `Active Matrix  : ${statusData.activeMatrixId || '(none)'}`,
    `Last Preview   : ${statusData.lastPreview ? `${statusData.lastPreview.id} (${statusData.lastPreview.kind})` : '(none)'}`,
    `History Count  : ${statusData.historyCount}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Run the PaperQuay warm-process REPL (interactive TTY or piped batch mode).
 *
 * @param {{
 *   catalog?: import('../core/operationCatalog.cjs').OperationCatalog;
 *   service?: any;
 *   serviceFactory?: (opts: { dataDir: string; allowParallelWrite?: boolean }) => any;
 *   dataDir?: string;
 *   sessionName?: string;
 *   allowParallel?: boolean;
 *   format?: string;
 *   failFast?: boolean;
 *   version?: string;
 *   entryPath?: string;
 *   stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
 *   stdout?: { write: (chunk: string) => unknown; isTTY?: boolean };
 *   stderr?: { write: (chunk: string) => unknown };
 *   env?: NodeJS.ProcessEnv;
 *   runCli?: (argv: readonly string[], io?: Record<string, any>) => Promise<{ exitCode: number; outputMode?: string }>;
 * }} [options]
 * @returns {Promise<{
 *   exitCode: number;
 *   sessionName: string;
 *   executedCommands: number;
 *   failedCommands: number;
 * }>}
 */
async function runRepl(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const env = options.env || process.env;
  const version = options.version || readCliVersion();
  const catalog = options.catalog || buildUnifiedCatalog();
  const sessionName = sanitizeSessionName(options.sessionName || env?.PQ_SESSION || DEFAULT_SESSION_NAME);
  const allowParallel = Boolean(options.allowParallel);
  const failFast = Boolean(options.failFast);
  const isInteractiveTty = Boolean(stdin && stdin.isTTY);
  const noColor = Boolean(env?.NO_COLOR || env?.PQ_NO_COLOR) || !(stdout && stdout.isTTY);

  const requestedFormat = String(options.format || env?.PQ_DEFAULT_FORMAT || 'auto').trim().toLowerCase();
  if (!VALID_REPL_FORMATS.has(requestedFormat)) {
    throw createOperationError(
      'INVALID_ARGS',
      `Invalid REPL format "${requestedFormat}". Allowed: auto, table, compact, json, jsonl, raw.`,
      { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }
  let currentFormat = requestedFormat;

  /** @type {(argv: readonly string[], io?: Record<string, any>) => Promise<{ exitCode: number; outputMode?: string }>} */
  const runCliFn = typeof options.runCli === 'function'
    ? options.runCli
    : /** @type {any} */ (require('./cliAdapter.cjs').runCli);

  // Acquire warm service ONCE and reuse across all REPL lines.
  /** @type {any} */
  let ownedService = null;
  /** @type {any} */
  let warmService = options.service || null;
  if (!warmService) {
    if (typeof options.serviceFactory === 'function') {
      ownedService = options.serviceFactory({
        dataDir: options.dataDir || '',
        ...(allowParallel ? { allowParallelWrite: true } : {}),
      });
      warmService = ownedService;
    } else {
      const { PaperQuayKnowledgeService } = require('../mcp/knowledgeMcpService.cjs');
      ownedService = new PaperQuayKnowledgeService({
        dataDir: options.dataDir || '',
        ...(allowParallel ? { allowParallelWrite: true } : {}),
      });
      warmService = ownedService;
    }
  }

  const effectiveDataDir = typeof options.dataDir === 'string' && options.dataDir.trim()
    ? options.dataDir.trim()
    : (typeof warmService?.appPaths?.dataDir === 'string' ? warmService.appPaths.dataDir : '');

  // Fallback in-memory session state when no persistent dataDir is available.
  /** @type {import('./sessionStore.cjs').CliSession} */
  let memorySession = loadCliSession('', sessionName);

  /** @returns {import('./sessionStore.cjs').CliSession} */
  function readCurrentSession() {
    if (effectiveDataDir) {
      return loadCliSession(effectiveDataDir, sessionName);
    }
    return memorySession;
  }

  /**
   * @param {'paper' | 'note' | 'category' | 'cat' | 'matrix'} kind
   * @param {string} id
   * @param {string | null} label
   */
  function updatePointer(kind, id, label) {
    if (effectiveDataDir) {
      return setSessionPointer(effectiveDataDir, sessionName, kind, id, label);
    }
    const normalizedKind = kind === 'cat' ? 'category' : kind;
    const trimmedId = String(id || '').trim();
    if (!trimmedId) {
      throw createOperationError('INVALID_ARGS', `Session pointer "${normalizedKind}" requires a non-empty ID.`, {
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      });
    }
    if (normalizedKind === 'paper') {
      memorySession.activePaperId = trimmedId;
      memorySession.activePaperTitle = label || null;
    } else if (normalizedKind === 'note') {
      memorySession.activeNoteId = trimmedId;
      memorySession.activeNoteTitle = label || null;
    } else if (normalizedKind === 'category') {
      memorySession.activeCategoryId = trimmedId;
    } else if (normalizedKind === 'matrix') {
      memorySession.activeMatrixId = trimmedId;
    } else {
      throw createOperationError('INVALID_ARGS', `Invalid session pointer kind "${kind}".`, {
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      });
    }
    memorySession.updatedAt = new Date().toISOString();
    return memorySession;
  }

  /** @param {'paper' | 'note' | 'category' | 'cat' | 'matrix' | 'preview' | 'all'} target */
  function clearPointer(target) {
    if (effectiveDataDir) {
      return clearSessionPointers(effectiveDataDir, sessionName, target);
    }
    const normalized = target === 'cat' ? 'category' : (target || 'all');
    const allowed = new Set(['paper', 'note', 'category', 'matrix', 'preview', 'all']);
    if (!allowed.has(normalized)) {
      throw createOperationError('INVALID_ARGS', `Invalid clear target "${target}".`, {
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      });
    }
    if (normalized === 'all' || normalized === 'paper') {
      memorySession.activePaperId = null;
      memorySession.activePaperTitle = null;
    }
    if (normalized === 'all' || normalized === 'note') {
      memorySession.activeNoteId = null;
      memorySession.activeNoteTitle = null;
    }
    if (normalized === 'all' || normalized === 'category') memorySession.activeCategoryId = null;
    if (normalized === 'all' || normalized === 'matrix') memorySession.activeMatrixId = null;
    if (normalized === 'all' || normalized === 'preview') memorySession.lastPreview = null;
    memorySession.updatedAt = new Date().toISOString();
    return memorySession;
  }

  /**
   * @param {{ command: string; ok: boolean; exitCode: number; summary?: string }} entry
   */
  function appendHistory(entry) {
    const timestamp = new Date().toISOString();
    if (effectiveDataDir) {
      try {
        recordSessionHistory(effectiveDataDir, sessionName, { ...entry, timestamp });
      } catch {}
      return;
    }
    memorySession.history.push({ ...entry, timestamp });
    if (memorySession.history.length > 50) {
      memorySession.history = memorySession.history.slice(memorySession.history.length - 50);
    }
    memorySession.updatedAt = timestamp;
  }

  let executedCommands = 0;
  let failedCommands = 0;
  /** @type {number} */
  let finalExitCode = CLI_EXIT_CODES.OK;
  let lineCounter = 0;

  /**
   * Emit a built-in result either as NDJSON (piped structured mode) or human/JSON output.
   *
   * @param {number} lineNo
   * @param {string} rawCommand
   * @param {unknown} data
   * @param {string} humanText
   */
  function emitBuiltinSuccess(lineNo, rawCommand, data, humanText) {
    const isStructuredPiped = !isInteractiveTty && (currentFormat === 'json' || currentFormat === 'jsonl');
    if (isStructuredPiped) {
      stdout.write(
        formatPipedNdjsonRecord({
          line: lineNo,
          command: rawCommand,
          ok: true,
          exitCode: CLI_EXIT_CODES.OK,
          data,
        }),
      );
      return;
    }
    if (currentFormat === 'json' || currentFormat === 'jsonl' || currentFormat === 'raw') {
      stdout.write(`${stripUtf8Bom(JSON.stringify(stripSensitiveMineruFields(data)))}\n`);
      return;
    }
    stdout.write(humanText);
  }

  /**
   * Emit a REPL error either as NDJSON (piped structured mode) or formatted stderr output.
   *
   * @param {number} lineNo
   * @param {string} rawCommand
   * @param {unknown} error
   * @returns {number}
   */
  function emitReplError(lineNo, rawCommand, error) {
    const sanitized = sanitizeCliError(error);
    const isStructuredPiped = !isInteractiveTty && (currentFormat === 'json' || currentFormat === 'jsonl');
    if (isStructuredPiped) {
      stdout.write(
        formatPipedNdjsonRecord({
          line: lineNo,
          command: rawCommand,
          ok: false,
          exitCode: sanitized.exitCode,
          error: sanitized,
        }),
      );
    } else if (currentFormat === 'json' || currentFormat === 'jsonl' || currentFormat === 'raw') {
      stdout.write(`${stripUtf8Bom(JSON.stringify({ ok: false, error: sanitized }))}\n`);
    } else {
      stderr.write(formatHumanError(sanitized));
    }
    return sanitized.exitCode;
  }

  /**
   * Execute a single input line. Returns `{ shouldStop: boolean; exitCode: number }`.
   *
   * @param {string} rawLine
   * @returns {Promise<{ shouldStop: boolean; exitCode: number }>}
   */
  async function executeReplLine(rawLine) {
    lineCounter += 1;
    const currentLineNo = lineCounter;
    const trimmed = String(rawLine ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) {
      return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
    }

    /** @type {string[]} */
    let tokens;
    try {
      tokens = tokenizeReplLine(rawLine);
    } catch (error) {
      executedCommands += 1;
      failedCommands += 1;
      const code = emitReplError(currentLineNo, trimmed, error);
      appendHistory({ command: trimmed, ok: false, exitCode: code });
      if (!isInteractiveTty && failFast) {
        finalExitCode = code;
        return { shouldStop: true, exitCode: code };
      }
      return { shouldStop: false, exitCode: code };
    }

    if (tokens.length === 0) {
      return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
    }

    const head = tokens[0].toLowerCase();

    // Built-in: exit / quit / q
    if (head === 'exit' || head === 'quit' || head === 'q') {
      return { shouldStop: true, exitCode: CLI_EXIT_CODES.OK };
    }

    executedCommands += 1;
    const isStructuredPiped = !isInteractiveTty && (currentFormat === 'json' || currentFormat === 'jsonl');

    try {
      // Built-in: status
      if (head === 'status') {
        const session = readCurrentSession();
        const statusData = {
          sessionName: session.sessionName,
          dataDir: effectiveDataDir || null,
          format: currentFormat,
          allowParallel,
          activePaperId: session.activePaperId,
          activePaperTitle: session.activePaperTitle,
          activeNoteId: session.activeNoteId,
          activeNoteTitle: session.activeNoteTitle,
          activeCategoryId: session.activeCategoryId,
          activeMatrixId: session.activeMatrixId,
          lastPreview: session.lastPreview,
          historyCount: session.history.length,
          updatedAt: session.updatedAt,
        };
        emitBuiltinSuccess(currentLineNo, trimmed, statusData, formatReplStatusText(statusData));
        return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
      }

      // Built-in: use <paper|note|category|matrix> <id> [label...]
      if (head === 'use') {
        const kind = tokens[1];
        const id = tokens[2];
        const label = tokens.length > 3 ? tokens.slice(3).join(' ') : null;
        if (!kind || !id) {
          throw createOperationError(
            'INVALID_ARGS',
            'Usage: use <paper|note|category|matrix> <id> [label]',
            { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
          );
        }
        const updated = updatePointer(/** @type {any} */ (kind), id, label);
        const normalizedKind = kind.toLowerCase() === 'cat' ? 'category' : kind.toLowerCase();
        const data = {
          sessionName: updated.sessionName,
          kind: normalizedKind,
          id,
          ...(label ? { label } : {}),
          activePaperId: updated.activePaperId,
          activeNoteId: updated.activeNoteId,
          activeCategoryId: updated.activeCategoryId,
          activeMatrixId: updated.activeMatrixId,
        };
        emitBuiltinSuccess(currentLineNo, trimmed, data, `Bound ${normalizedKind} -> ${id}\n`);
        appendHistory({ command: trimmed, ok: true, exitCode: CLI_EXIT_CODES.OK });
        return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
      }

      // Built-in: clear [paper|note|category|matrix|preview|all]
      if (head === 'clear') {
        const target = tokens[1] || 'all';
        const updated = clearPointer(/** @type {any} */ (target));
        const data = {
          sessionName: updated.sessionName,
          cleared: target.toLowerCase() === 'cat' ? 'category' : target.toLowerCase(),
          activePaperId: updated.activePaperId,
          activeNoteId: updated.activeNoteId,
          activeCategoryId: updated.activeCategoryId,
          activeMatrixId: updated.activeMatrixId,
          lastPreview: updated.lastPreview,
        };
        emitBuiltinSuccess(currentLineNo, trimmed, data, `Cleared session pointer: ${data.cleared}\n`);
        appendHistory({ command: trimmed, ok: true, exitCode: CLI_EXIT_CODES.OK });
        return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
      }

      // Built-in: history [limit]
      if (head === 'history') {
        let limit = 20;
        if (tokens[1] === '--limit' && tokens[2]) {
          const parsedLimit = Number(tokens[2]);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
            throw createOperationError('INVALID_ARGS', `Invalid history limit "${tokens[2]}"`, {
              exitCode: CLI_EXIT_CODES.INVALID_ARGS,
            });
          }
          limit = parsedLimit;
        } else if (tokens[1] && tokens[1].startsWith('--limit=')) {
          const rawVal = tokens[1].slice('--limit='.length);
          const parsedLimit = Number(rawVal);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
            throw createOperationError('INVALID_ARGS', `Invalid history limit "${rawVal}"`, {
              exitCode: CLI_EXIT_CODES.INVALID_ARGS,
            });
          }
          limit = parsedLimit;
        } else if (tokens[1]) {
          const parsedLimit = Number(tokens[1]);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
            throw createOperationError('INVALID_ARGS', `Invalid history limit "${tokens[1]}"`, {
              exitCode: CLI_EXIT_CODES.INVALID_ARGS,
            });
          }
          limit = parsedLimit;
        }
        const session = readCurrentSession();
        const entries = session.history.slice(-limit);
        const data = {
          sessionName: session.sessionName,
          count: entries.length,
          total: session.history.length,
          entries,
        };
        const humanText = entries.length === 0
          ? '(no history)\n'
          : `${entries.map((entry, idx) => `${String(idx + 1).padStart(2, ' ')}. [${entry.ok ? 'OK' : `ERR:${entry.exitCode}`}] ${entry.command}`).join('\n')}\n`;
        emitBuiltinSuccess(currentLineNo, trimmed, data, humanText);
        return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
      }

      // Built-in: format <auto|table|compact|json|jsonl|raw>
      if (head === 'format') {
        if (tokens.length === 1) {
          emitBuiltinSuccess(currentLineNo, trimmed, { format: currentFormat }, `Current format: ${currentFormat}\n`);
          return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
        }
        const nextFormat = tokens[1].trim().toLowerCase();
        if (!VALID_REPL_FORMATS.has(nextFormat)) {
          throw createOperationError(
            'INVALID_ARGS',
            `Invalid format "${tokens[1]}". Allowed: auto, table, compact, json, jsonl, raw.`,
            { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
          );
        }
        currentFormat = nextFormat;
        emitBuiltinSuccess(currentLineNo, trimmed, { format: currentFormat }, `Format set to: ${currentFormat}\n`);
        return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
      }

      // Built-in: help [group] [action]
      if (head === 'help') {
        if (tokens.length === 1) {
          const groups = [...new Set(catalog.list().map((op) => op.cliMeta.path[0]))].sort();
          emitBuiltinSuccess(
            currentLineNo,
            trimmed,
            { builtins: REPL_BUILTINS, groups },
            formatReplHelpText(catalog),
          );
          return { shouldStop: false, exitCode: CLI_EXIT_CODES.OK };
        }
        if (isStructuredPiped) {
          const capOut = createCaptureStream();
          const capErr = createCaptureStream();
          const res = await runCliFn(['help', ...tokens.slice(1)], {
            catalog,
            service: warmService,
            dataDir: effectiveDataDir,
            inRepl: true,
            stdout: capOut.stream,
            stderr: capErr.stream,
            stdin,
            version,
            entryPath: options.entryPath,
            env,
          });
          const parsedHelp = parseDelegatedOutput(capOut.read(), capErr.read(), res.exitCode);
          const ok = res.exitCode === CLI_EXIT_CODES.OK;
          if (!ok) failedCommands += 1;
          stdout.write(
            formatPipedNdjsonRecord({
              line: currentLineNo,
              command: trimmed,
              ok,
              exitCode: res.exitCode,
              ...(ok ? { data: parsedHelp.data } : { error: parsedHelp.error }),
            }),
          );
          if (!ok && failFast) {
            finalExitCode = res.exitCode;
            return { shouldStop: true, exitCode: res.exitCode };
          }
          return { shouldStop: false, exitCode: res.exitCode };
        }

        const helpRes = await runCliFn(['help', ...tokens.slice(1)], {
          catalog,
          service: warmService,
          dataDir: effectiveDataDir,
          inRepl: true,
          stdout,
          stderr,
          stdin,
          version,
          entryPath: options.entryPath,
          env,
        });
        if (helpRes.exitCode !== CLI_EXIT_CODES.OK) {
          failedCommands += 1;
        }
        return { shouldStop: false, exitCode: helpRes.exitCode };
      }

      // Delegate any other line to `runCli` using the warm service!
      const currentSession = readCurrentSession();
      const expandedTokens = expandSessionAliasesInTokens(tokens, currentSession);

      /** @type {string[]} */
      const inheritedFlags = [];
      if (!hasAnyFlag(expandedTokens, ['--session'])) {
        inheritedFlags.push('--session', sessionName);
      }
      if (effectiveDataDir && !hasAnyFlag(expandedTokens, ['--data-dir'])) {
        inheritedFlags.push('--data-dir', effectiveDataDir);
      }
      if (allowParallel && !hasAnyFlag(expandedTokens, ['--allow-parallel'])) {
        inheritedFlags.push('--allow-parallel');
      }

      const explicitFormatOnLine = hasAnyFlag(expandedTokens, [
        '--json',
        '--jsonl',
        '--raw',
        '--format',
        '--ids-only',
        '--quiet',
        '-Q',
      ]);
      if (isStructuredPiped) {
        if (!explicitFormatOnLine) {
          inheritedFlags.push('--json');
        }
      } else if (!explicitFormatOnLine && currentFormat !== 'auto') {
        inheritedFlags.push('--format', currentFormat);
      }

      const delegatedArgv = [...expandedTokens, ...inheritedFlags];

      if (isStructuredPiped) {
        const capOut = createCaptureStream();
        const capErr = createCaptureStream();
        const res = await runCliFn(delegatedArgv, {
          catalog,
          service: warmService,
          dataDir: effectiveDataDir,
          inRepl: true,
          stdout: capOut.stream,
          stderr: capErr.stream,
          stdin,
          version,
          entryPath: options.entryPath,
          env,
        });
        const parsed = parseDelegatedOutput(capOut.read(), capErr.read(), res.exitCode);
        const ok = res.exitCode === CLI_EXIT_CODES.OK;
        if (!ok) failedCommands += 1;
        stdout.write(
          formatPipedNdjsonRecord({
            line: currentLineNo,
            command: trimmed,
            ok,
            exitCode: res.exitCode,
            ...(ok ? { data: parsed.data } : { error: parsed.error }),
          }),
        );
        appendHistory({ command: trimmed, ok, exitCode: res.exitCode });
        if (!ok && failFast) {
          finalExitCode = res.exitCode;
          return { shouldStop: true, exitCode: res.exitCode };
        }
        return { shouldStop: false, exitCode: res.exitCode };
      }

      const res = await runCliFn(delegatedArgv, {
        catalog,
        service: warmService,
        dataDir: effectiveDataDir,
        inRepl: true,
        stdout,
        stderr,
        stdin,
        version,
        entryPath: options.entryPath,
        env,
      });
      const ok = res.exitCode === CLI_EXIT_CODES.OK;
      if (!ok) failedCommands += 1;
      appendHistory({ command: trimmed, ok, exitCode: res.exitCode });
      if (!ok && !isInteractiveTty && failFast) {
        finalExitCode = res.exitCode;
        return { shouldStop: true, exitCode: res.exitCode };
      }
      return { shouldStop: false, exitCode: res.exitCode };
    } catch (error) {
      failedCommands += 1;
      const code = emitReplError(currentLineNo, trimmed, error);
      appendHistory({ command: trimmed, ok: false, exitCode: code });
      if (!isInteractiveTty && failFast) {
        finalExitCode = code;
        return { shouldStop: true, exitCode: code };
      }
      return { shouldStop: false, exitCode: code };
    }
  }

  try {
    if (!isInteractiveTty) {
      const rl = readline.createInterface({
        input: stdin,
        crlfDelay: Infinity,
        terminal: false,
      });
      try {
        for await (const rawLine of rl) {
          const outcome = await executeReplLine(rawLine);
          if (outcome.shouldStop) {
            break;
          }
        }
      } finally {
        try {
          rl.close();
        } catch {}
      }
    } else {
      const initialSession = readCurrentSession();
      const banner = renderReplBanner({
        version,
        dataDir: effectiveDataDir,
        session: initialSession,
        skillPath: resolveSkillDocPath(),
        isTTY: Boolean(stdout && stdout.isTTY),
        noColor,
      });
      stdout.write(banner);

      await new Promise((resolve) => {
        const rl = readline.createInterface({
          input: stdin,
          output: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (stdout)),
          crlfDelay: Infinity,
          terminal: true,
        });

        /** @type {string[]} */
        const pendingLines = [];
        let draining = false;
        let rlClosed = false;
        let shouldStop = false;
        let inFlight = false;
        let lastSigintAt = 0;

        const maybeFinish = () => {
          if (rlClosed && !draining) {
            resolve(undefined);
          }
        };

        const drainQueue = async () => {
          if (draining) return;
          draining = true;
          try {
            while (pendingLines.length > 0 && !shouldStop) {
              const nextLine = /** @type {string} */ (pendingLines.shift());
              inFlight = true;
              try {
                const outcome = await executeReplLine(nextLine);
                if (outcome.shouldStop) {
                  shouldStop = true;
                  break;
                }
              } finally {
                inFlight = false;
              }
            }
          } finally {
            draining = false;
          }

          if (shouldStop) {
            try {
              rl.close();
            } catch {}
            maybeFinish();
            return;
          }

          if (rlClosed) {
            maybeFinish();
            return;
          }

          rl.setPrompt(formatReplPrompt(readCurrentSession(), sessionName));
          rl.prompt();
        };

        rl.on('line', (line) => {
          pendingLines.push(line);
          void drainQueue();
        });

        rl.on('SIGINT', () => {
          if (inFlight) {
            stdout.write('\n');
            return;
          }
          const now = Date.now();
          if (now - lastSigintAt <= 1500) {
            stdout.write('\n');
            shouldStop = true;
            try {
              rl.close();
            } catch {}
            return;
          }
          lastSigintAt = now;
          stdout.write('\n(Press Ctrl+C again or type "exit" to quit)\n');
          rl.setPrompt(formatReplPrompt(readCurrentSession(), sessionName));
          rl.prompt();
        });

        rl.on('close', () => {
          rlClosed = true;
          maybeFinish();
        });

        rl.setPrompt(formatReplPrompt(initialSession, sessionName));
        rl.prompt();
      });
    }
  } finally {
    if (ownedService && typeof ownedService.close === 'function') {
      try {
        ownedService.close();
      } catch {}
      ownedService = null;
    }
  }

  return {
    exitCode: finalExitCode,
    sessionName,
    executedCommands,
    failedCommands,
  };
}

module.exports = {
  REPL_BUILTINS,
  VALID_REPL_FORMATS,
  formatReplPrompt,
  renderReplBanner,
  resolveSkillDocPath,
  runRepl,
  tokenizeReplLine,
};
