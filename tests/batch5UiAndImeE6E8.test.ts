import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { isImeComposing } from '../src/utils/ime.ts';
import {
  dispatchGlobalShortcutEvent,
  registerCommands,
} from '../src/ui/commands.ts';

function read(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), 'utf8');
}

test('E8: isImeComposing detects nativeEvent.isComposing, event.isComposing and keyCode 229', () => {
  assert.equal(isImeComposing({ isComposing: true }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ keyCode: 229 }), true);
  assert.equal(isImeComposing({ nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeComposing({ isComposing: false, keyCode: 13 }), false);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } }), false);
  assert.equal(isImeComposing(null), false);
});

test('E8: dispatchGlobalShortcutEvent dynamically dispatches registered commands beyond f/w/, and blocks IME', () => {
  let triggeredCustom = 0;
  let triggeredEditable = 0;
  let paletteCount = 0;

  const unregister = registerCommands([
    {
      id: 'test.custom-shift-p',
      title: 'Custom Shift+P',
      shortcut: 'mod+shift+p',
      run: () => {
        triggeredCustom += 1;
      },
    },
    {
      id: 'test.editable-allowed',
      title: 'Allow in editable',
      shortcut: 'mod+alt+e',
      allowInEditable: true,
      run: () => {
        triggeredEditable += 1;
      },
    },
  ]);

  try {
    let prevented = 0;
    const base = {
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      key: 'P',
      target: null,
      preventDefault: () => {
        prevented += 1;
      },
    };

    // 正常动态分派任意已注册组合键
    assert.equal(
      dispatchGlobalShortcutEvent(base, {
        mac: false,
        onCommandPalette: () => {
          paletteCount += 1;
        },
      }),
      true,
    );
    assert.equal(triggeredCustom, 1);
    assert.equal(prevented, 1);

    // 中文 IME 合成中必须阻断，不得误触发快捷键
    assert.equal(
      dispatchGlobalShortcutEvent(
        { ...base, isComposing: true },
        {
          mac: false,
          onCommandPalette: () => {
            paletteCount += 1;
          },
        },
      ),
      false,
    );
    assert.equal(triggeredCustom, 1);

    // 支持 mod+alt 组合键动态分派
    assert.equal(
      dispatchGlobalShortcutEvent(
        {
          ctrlKey: true,
          metaKey: false,
          shiftKey: false,
          altKey: true,
          key: 'e',
          target: null,
          preventDefault: () => {
            prevented += 1;
          },
        },
        {
          mac: false,
          onCommandPalette: () => {
            paletteCount += 1;
          },
        },
      ),
      true,
    );
    assert.equal(triggeredEditable, 1);

    // Cmd/Ctrl+K 仍正常打开命令面板
    assert.equal(
      dispatchGlobalShortcutEvent(
        {
          ctrlKey: true,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          key: 'k',
          target: null,
          preventDefault: () => {
            prevented += 1;
          },
        },
        {
          mac: false,
          onCommandPalette: () => {
            paletteCount += 1;
          },
        },
      ),
      true,
    );
    assert.equal(paletteCount, 1);
  } finally {
    unregister();
  }
});

test('E7 & E8: QA retrieval controls expose ARIA group/pressed semantics and bilingual hit counts', () => {
  const chat = [
    read('src/features/reader/assistantSidebarChat.tsx'),
    read('src/features/reader/chat/QaComposerBar.tsx'),
    read('src/features/reader/chat/RetrievalTraceBlock.tsx'),
  ].join('\n');
  assert.match(chat, /role="group"[\s\S]{0,120}aria-label=\{l\('检索模式', 'Retrieval mode'\)\}/);
  assert.match(chat, /aria-pressed=\{qaRetrievalMode === mode\}/);
  assert.match(chat, /role="group"[\s\S]{0,120}aria-label=\{l\('检索范围', 'Retrieval scope'\)\}/);
  assert.match(chat, /aria-pressed=\{qaScopeMode === mode\}/);
  assert.match(chat, /l\(`\$\{step\.hitCount\} 条命中`, `\$\{step\.hitCount\} hits`\)/);
  assert.equal(/>\s*\{step\.hitCount\} hits/.test(chat), false);
});

test('E8: CommandPalette, TextInputDialog, App, BlockViewer and PDF views clear IME and single-language gaps', () => {
  const palette = read('src/ui/commandPalette.tsx');
  assert.match(palette, /isImeComposing\(event\)/);
  assert.match(palette, /l\('搜索命令…', 'Search commands…'\)/);
  assert.equal(palette.includes('Search commands, papers, or notes'), false);

  const textDialog = read('src/ui/textInputDialog.tsx');
  assert.match(textDialog, /!isImeComposing\(event\)/);

  const app = read('src/app/App.tsx');
  assert.equal(app.includes("'bijij'"), false, 'typo bijij must be fixed to biji');
  assert.match(app, /'biji'/);
  assert.match(app, /工作区加载失败/);
  assert.match(app, /重新加载工作区/);

  const blockViewer = read('src/features/blocks/BlockViewer.tsx');
  assert.match(blockViewer, /l\(`· \$\{staleCount\} 失效`, `· \$\{staleCount\} stale`\)/);

  const pdfViewer = read('src/features/pdf/PdfViewer.tsx');
  assert.equal(
    pdfViewer.includes("l('After opening a paper"),
    false,
    'PdfViewer empty state must provide Chinese copy',
  );
  assert.equal(
    pdfViewer.includes("l('The desktop app is loading"),
    false,
    'PdfViewer loading state must provide Chinese copy',
  );

  const pdfAnnotations = read('src/features/pdf/hooks/usePdfAnnotations.ts');
  assert.match(pdfAnnotations, /PDF 批注工具尚未就绪/);
  assert.match(pdfAnnotations, /请先在 PDF 中选中文本，再创建高亮/);
  assert.match(pdfAnnotations, /不能覆盖原始 PDF/);

  const pdfLifecycle = read('src/features/pdf/hooks/usePdfDocumentLifecycle.ts');
  assert.match(pdfLifecycle, /current === 'Fit width'/);
});
