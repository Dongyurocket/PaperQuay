import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), 'utf8');
const countLines = (source: string) => source.replace(/\r\n/g, '\n').split('\n').length;

const MAX_MODULE_LINES = 800;

const REQUIRED_CHAT_MODULES = [
  {
    file: 'src/features/reader/chat/RetrievalTraceBlock.tsx',
    exports: [/export function RetrievalTraceBlock\b/],
  },
  {
    file: 'src/features/reader/chat/ChatMessageRow.tsx',
    exports: [/export interface ChatMessageRowProps\b/, /export const ChatMessageRow\b/],
  },
  {
    file: 'src/features/reader/chat/HtmlAnswerFrame.tsx',
    exports: [
      /export function HtmlAnswerFrame\b/,
      /export function HtmlAnswerPreview\b/,
      /export function shouldRenderHtmlAnswerPreview\b/,
    ],
  },
  {
    file: 'src/features/reader/chat/QaComposerBar.tsx',
    exports: [/export interface QaComposerBarProps\b/, /export function QaComposerBar\b/],
  },
] as const;

const PDF_HOOK_FILES = [
  'src/features/pdf/hooks/usePdfScrollRestore.ts',
  'src/features/pdf/hooks/usePdfAnnotations.ts',
  'src/features/pdf/hooks/usePdfBlockOverlay.tsx',
  'src/features/pdf/hooks/usePdfDocumentLifecycle.ts',
  'src/features/pdf/hooks/usePdfOutline.ts',
  'src/features/pdf/hooks/usePdfSelection.ts',
  'src/features/pdf/hooks/usePdfThumbnails.ts',
] as const;

test('F1: assistantSidebarChat.tsx and all src/features/reader/chat modules stay at or below 800 lines', () => {
  const shellPath = 'src/features/reader/assistantSidebarChat.tsx';
  assert.equal(existsSync(path.join(root, shellPath)), true, `${shellPath} must exist`);
  const shellLines = countLines(read(shellPath));
  assert.ok(
    shellLines <= MAX_MODULE_LINES,
    `${shellPath} must be <= ${MAX_MODULE_LINES} lines, found ${shellLines}`,
  );

  const chatDir = path.join(root, 'src/features/reader/chat');
  assert.equal(existsSync(chatDir), true, 'src/features/reader/chat directory must exist');

  const chatFiles = readdirSync(chatDir)
    .filter((name) => /\.(?:ts|tsx)$/.test(name))
    .sort();
  assert.ok(chatFiles.length >= REQUIRED_CHAT_MODULES.length, 'chat directory must contain split modules');

  for (const name of chatFiles) {
    const relPath = `src/features/reader/chat/${name}`;
    const lines = countLines(read(relPath));
    assert.ok(
      lines <= MAX_MODULE_LINES,
      `${relPath} must be <= ${MAX_MODULE_LINES} lines, found ${lines}`,
    );
  }
});

test('F1: required chat domain modules exist and assistantSidebarChat.tsx preserves public exports', () => {
  for (const mod of REQUIRED_CHAT_MODULES) {
    assert.equal(existsSync(path.join(root, mod.file)), true, `${mod.file} must exist`);
    const source = read(mod.file);
    for (const pattern of mod.exports) {
      assert.match(source, pattern, `${mod.file} must match ${pattern}`);
    }
  }

  const shell = read('src/features/reader/assistantSidebarChat.tsx');
  assert.match(shell, /export type \{ QaScopePaperOption \}/, 'must re-export QaScopePaperOption');
  assert.match(shell, /export interface ChatWorkspacePanelProps\b/, 'must export ChatWorkspacePanelProps');
  assert.match(shell, /export function ChatWorkspacePanel\b/, 'must export ChatWorkspacePanel');
  assert.match(shell, /export function ChatPanel\b/, 'must export ChatPanel');

  assert.match(shell, /from '\.\/chat\/ChatMessageRow'/);
  assert.match(shell, /from '\.\/chat\/QaComposerBar'/);
  assert.match(shell, /from '\.\/chat\/ChatHistoryPopover'/);
  assert.match(shell, /from '\.\/chat\/chatHelpers'/);
});

test('F1: split chat modules preserve security, streaming isolation, and ARIA/i18n invariants', () => {
  const htmlFrame = read('src/features/reader/chat/HtmlAnswerFrame.tsx');
  assert.match(htmlFrame, /sanitizeHtmlAnswerFragment/);
  assert.match(htmlFrame, /citationBridgeCleanupRef\.current\?\.\(\)/);

  const composer = read('src/features/reader/chat/QaComposerBar.tsx');
  assert.match(composer, /role="group"[\s\S]{0,120}aria-label=\{l\('检索模式', 'Retrieval mode'\)\}/);
  assert.match(composer, /aria-pressed=\{qaRetrievalMode === mode\}/);
  assert.match(composer, /role="group"[\s\S]{0,120}aria-label=\{l\('检索范围', 'Retrieval scope'\)\}/);
  assert.match(composer, /aria-pressed=\{qaScopeMode === mode\}/);

  const trace = read('src/features/reader/chat/RetrievalTraceBlock.tsx');
  assert.match(trace, /l\(`\$\{step\.hitCount\} 条命中`, `\$\{step\.hitCount\} hits`\)/);
  assert.match(trace, /trace\?\.roundNotes\?\.map\(/);

  const row = read('src/features/reader/chat/ChatMessageRow.tsx');
  assert.match(row, /useSyncExternalStore/);
  assert.match(row, /memo\(/);
  assert.match(row, /cacheNormalization=\{!isStreaming\}/);
});

test('F3: PDF hooks do not silence react-hooks/exhaustive-deps with eslint-disable comments', () => {
  for (const file of PDF_HOOK_FILES) {
    const source = read(file);
    assert.equal(
      /eslint-disable[^\n]*exhaustive-deps/.test(source),
      false,
      `${file} must not disable react-hooks/exhaustive-deps`,
    );
  }
});
