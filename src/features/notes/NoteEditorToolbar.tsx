import { Button, IconButton } from '../../ui/button';
import { Menu, type MenuEntry } from '../../ui/menu';
import { safeNoteUrl } from './notesTiptap';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import {
  Bold,
  BookMarked,
  ChevronDown,
  Code2,
  Ellipsis,
  FileText,
  X,
  Heading1,
  Heading2,
  Highlighter,
  ImageIcon,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Pilcrow,
  Quote,
  Redo2,
  Sigma,
  SquareSigma,
  Strikethrough,
  Table2,
  Undo2,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { focusTextPosition } from './noteEditorBlockUtils.ts';
import { toggleTaskListAtSelection } from './noteTaskList.ts';
import { toast } from '../../ui/toast';
import { insertImageFilesIntoView } from './editor/images';
import {
  componentBlockNode,
  NOTE_TEMPLATES,
  paragraphNode,
  templateContentForLocale,
  type NoteTemplate,
} from './noteEditorUtils';
import { extractNoteReferences, referenceListHeadingForLocale, upsertNoteReferenceList } from './noteReferences';
import { NOTE_CITATION_STYLE_OPTIONS, type NoteCitationStyle } from './bibliography';
import type { LiteraturePaper } from '../../types/library';
import type { NoteAnchor } from '../../types/notes';
import { useAppLocale, useLocaleText } from '../../i18n/uiLanguage';
import { isImeComposing } from '../../utils/ime';

const TABLE_MENU_WIDTH = 208;
const TABLE_MENU_HEIGHT = 230;
const FLOATING_MENU_GAP = 8;
const FLOATING_MENU_PADDING = 12;

function getFloatingMenuPosition(anchor: HTMLElement, width: number, height: number) {
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(
    FLOATING_MENU_PADDING,
    Math.min(rect.left, window.innerWidth - width - FLOATING_MENU_PADDING),
  );
  const bottomTop = rect.bottom + FLOATING_MENU_GAP;
  const top = bottomTop + height <= window.innerHeight - FLOATING_MENU_PADDING
    ? bottomTop
    : Math.max(FLOATING_MENU_PADDING, rect.top - height - FLOATING_MENU_GAP);

  return { left, top };
}

interface ToolbarButtonProps {
  active?: boolean;
  ariaExpanded?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}

function ToolbarButton({ active, ariaExpanded, buttonRef, disabled, title, onClick, children }: ToolbarButtonProps) {
  return (
    <button
      ref={buttonRef}
      type="button"
      title={title}
      aria-label={title}
      aria-expanded={ariaExpanded}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'pq-icon-button h-7 w-7 shrink-0',
        active ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]' : '',
      )}
    >
      {children}
    </button>
  );
}

interface ToolbarEditorState {
  isParagraph: boolean;
  isHeading1: boolean;
  isHeading2: boolean;
  isBold: boolean;
  isItalic: boolean;
  isStrike: boolean;
  isHighlight: boolean;
  isBulletList: boolean;
  isOrderedList: boolean;
  isTaskList: boolean;
  isBlockquote: boolean;
  isCodeBlock: boolean;
  isLink: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const EMPTY_TOOLBAR_STATE: ToolbarEditorState = {
  isParagraph: false,
  isHeading1: false,
  isHeading2: false,
  isBold: false,
  isItalic: false,
  isStrike: false,
  isHighlight: false,
  isBulletList: false,
  isOrderedList: false,
  isTaskList: false,
  isBlockquote: false,
  isCodeBlock: false,
  isLink: false,
  canUndo: false,
  canRedo: false,
};

export function NoteEditorToolbar({
  editor,
  papers = [],
  anchors = [],
  citationStyle = 'gbt7714',
  onCitationStyleChange,
  referencePickerOpen = false,
  onReferencePickerToggle,
  onReferencePickerClose,
}: {
  editor: Editor | null;
  papers?: LiteraturePaper[];
  anchors?: NoteAnchor[];
  citationStyle?: NoteCitationStyle;
  onCitationStyleChange?: (style: NoteCitationStyle) => void;
  referencePickerOpen?: boolean;
  onReferencePickerToggle?: () => void;
  onReferencePickerClose?: () => void;
}) {
  const l = useLocaleText();
  const locale = useAppLocale();
  const [tableOpen, setTableOpen] = useState(false);
  const [tableSize, setTableSize] = useState({ rows: 3, cols: 3 });
  const [tableMenuPosition, setTableMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [referenceQuery, setReferenceQuery] = useState('');
  const [referenceListHint, setReferenceListHint] = useState('');
  const [inputMenu, setInputMenu] = useState<null | {
    kind: 'link' | 'image' | 'math' | 'blockMath';
    value: string;
  }>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const tableButtonRef = useRef<HTMLButtonElement | null>(null);
  const tableMenuRef = useRef<HTMLDivElement | null>(null);
  const templateContainerRef = useRef<HTMLDivElement | null>(null);
  const referencePickerContainerRef = useRef<HTMLDivElement | null>(null);
  const inputMenuRef = useRef<HTMLFormElement | null>(null);
  const mathButtonRef = useRef<HTMLButtonElement | null>(null);
  const linkButtonRef = useRef<HTMLButtonElement | null>(null);
  const imageButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeReferencePicker = useCallback(() => {
    setReferenceQuery('');
    setReferenceListHint('');
    onReferencePickerClose?.();
  }, [onReferencePickerClose]);
  const editorState = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => {
      if (!currentEditor || currentEditor.isDestroyed) return EMPTY_TOOLBAR_STATE;

      try {
        return {
          isParagraph: currentEditor.isActive('paragraph'),
          isHeading1: currentEditor.isActive('heading', { level: 1 }),
          isHeading2: currentEditor.isActive('heading', { level: 2 }),
          isBold: currentEditor.isActive('bold'),
          isItalic: currentEditor.isActive('italic'),
          isStrike: currentEditor.isActive('strike'),
          isHighlight: currentEditor.isActive('highlight'),
          isBulletList: currentEditor.isActive('bulletList'),
          isOrderedList: currentEditor.isActive('orderedList'),
          isTaskList: currentEditor.isActive('taskList'),
          isBlockquote: currentEditor.isActive('blockquote'),
          isCodeBlock: currentEditor.isActive('codeBlock'),
          isLink: currentEditor.isActive('link'),
          canUndo: currentEditor.can().undo(),
          canRedo: currentEditor.can().redo(),
        };
      } catch {
        return EMPTY_TOOLBAR_STATE;
      }
    },
  }) ?? EMPTY_TOOLBAR_STATE;

  useEffect(() => {
    if (!tableOpen) {
      setTableMenuPosition(null);
      return undefined;
    }

    const updateTableMenuPosition = () => {
      const anchor = tableButtonRef.current;
      if (!anchor) return;

      setTableMenuPosition(getFloatingMenuPosition(anchor, TABLE_MENU_WIDTH, TABLE_MENU_HEIGHT));
    };

    updateTableMenuPosition();
    const closeOnOutsidePointer = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (tableButtonRef.current?.contains(target) || tableMenuRef.current?.contains(target)) return;

      setTableOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setTableOpen(false);
    };

    window.addEventListener('resize', updateTableMenuPosition);
    window.addEventListener('scroll', updateTableMenuPosition, true);
    window.addEventListener('pointerdown', closeOnOutsidePointer);
    window.addEventListener('mousedown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);

    return () => {
      window.removeEventListener('resize', updateTableMenuPosition);
      window.removeEventListener('scroll', updateTableMenuPosition, true);
      window.removeEventListener('pointerdown', closeOnOutsidePointer);
      window.removeEventListener('mousedown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [tableOpen]);

  useEffect(() => {
    if (!templateOpen) return undefined;

    const closeOnOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (templateContainerRef.current?.contains(target)) return;
      setTemplateOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setTemplateOpen(false);
    };

    window.addEventListener('pointerdown', closeOnOutside);
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutside);
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [templateOpen]);

  useEffect(() => {
    if (!referencePickerOpen) return undefined;

    const closeOnOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (referencePickerContainerRef.current?.contains(target)) return;
      closeReferencePicker();
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') closeReferencePicker();
    };

    window.addEventListener('pointerdown', closeOnOutside);
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutside);
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [closeReferencePicker, referencePickerOpen]);

  useEffect(() => {
    if (!inputMenu) return undefined;

    const closeOnOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        inputMenuRef.current?.contains(target) ||
        mathButtonRef.current?.contains(target) ||
        linkButtonRef.current?.contains(target) ||
        imageButtonRef.current?.contains(target)
      ) {
        return;
      }
      setInputMenu(null);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setInputMenu(null);
    };

    window.addEventListener('pointerdown', closeOnOutside);
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutside);
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [inputMenu]);

  useEffect(() => {
    if (referencePickerOpen) {
      setReferenceQuery('');
      setReferenceListHint('');
    }
  }, [referencePickerOpen]);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [moreAnchor, setMoreAnchor] = useState<HTMLButtonElement | null>(null);
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 800));
    observer.observe(bar);
    return () => observer.disconnect();
  }, [editor]);

  if (!editor) {
    return (
      <div className="flex h-10 items-center border-b border-[var(--pq-border)] px-3 text-xs text-[var(--pq-text-faint)]">
        {l('加载编辑器…', 'Loading editor...')}
      </div>
    );
  }

  const chain = () => editor.chain().focus();
  const toggleTableMenu = () => {
    const nextOpen = !tableOpen;

    setInputMenu(null);
    setTemplateOpen(false);
    if (referencePickerOpen) closeReferencePicker();
    setTableOpen(nextOpen);
    if (nextOpen && tableButtonRef.current) {
      setTableMenuPosition(getFloatingMenuPosition(tableButtonRef.current, TABLE_MENU_WIDTH, TABLE_MENU_HEIGHT));
    }
  };
  const openInputMenu = (kind: 'link' | 'image' | 'math' | 'blockMath') => {
    const previousUrl = kind === 'link'
      ? String(editor.getAttributes('link').href ?? '')
      : '';

    setTableOpen(false);
    setTemplateOpen(false);
    if (referencePickerOpen) closeReferencePicker();
    setInputMenu({ kind, value: kind === 'math' || kind === 'blockMath' ? 'E = mc^2' : previousUrl });
  };
  const insertTemplate = (template: NoteTemplate) => {
    chain().insertContent([...templateContentForLocale(template, locale), paragraphNode()]).run();
    setTemplateOpen(false);
  };
  const insertComponentBlock = () => {
    const insertAt = editor.state.selection.to;
    chain()
      .insertContent(componentBlockNode(l('分区卡片', 'Section card')), { updateSelection: false })
      .run();
    focusTextPosition(editor, insertAt + 2);
  };
  const normalizedReferenceQuery = referenceQuery.trim().toLocaleLowerCase();
  const filteredReferencePapers = papers
    .filter((paper) =>
      !normalizedReferenceQuery ||
      paper.id.toLocaleLowerCase().includes(normalizedReferenceQuery) ||
      (paper.title ?? '').toLocaleLowerCase().includes(normalizedReferenceQuery))
    .slice(0, 8);
  const insertPaperReference = (paper: LiteraturePaper) => {
    chain()
      .insertContent([
        { type: 'paperReference', attrs: { paperId: paper.id, label: paper.title || paper.id } },
        { type: 'text', text: ' ' },
      ])
      .run();
    closeReferencePicker();
  };
  const insertReferenceList = () => {
    // 实时从当前文档与锚点派生，保证摘录卡引用的文献一并进入文末参考文献列表。
    const entries = extractNoteReferences(editor.getJSON(), anchors);
    if (entries.length === 0) {
      setReferenceListHint(l('笔记中还没有参考文献引用，请先插入引用。', 'No references in this note yet. Insert a citation first.'));
      return;
    }
    upsertNoteReferenceList(editor, entries, papers, citationStyle, referenceListHeadingForLocale(locale));
    closeReferencePicker();
  };
  const submitInputMenu = () => {
    if (!inputMenu) return;

    const value = inputMenu.value.trim();
    if (value && (inputMenu.kind === 'image' || inputMenu.kind === 'link') &&
        !safeNoteUrl(value, inputMenu.kind === 'image')) {
      toast.error(l('请输入安全的链接或图片地址。', 'Enter a safe link or image URL.'));
      return;
    }
    if (inputMenu.kind === 'link') {
      if (!value) {
        chain().unsetLink().run();
      } else {
        chain().extendMarkRange('link').setLink({ href: value }).run();
      }
    } else if (inputMenu.kind === 'image') {
      if (value) chain().setImage({ src: value }).run();
    } else if (value) {
      if (inputMenu.kind === 'blockMath') chain().insertBlockMath({ latex: value }).run();
      else chain().insertInlineMath({ latex: value }).run();
    }

    setInputMenu(null);
  };

  const toggleTasks = () => {
    if (toggleTaskListAtSelection(editor) === 'unavailable') {
      toast({ tone: 'info', message: l('当前位置无法创建任务列表', 'Cannot create a task list here') });
    }
  };
  const formatActions = [
    { id: 'paragraph', label: l('正文', 'Paragraph'), icon: Pilcrow, checked: editorState.isParagraph, run: () => chain().setParagraph().run() },
    { id: 'heading1', label: l('一级标题', 'Heading 1'), icon: Heading1, checked: editorState.isHeading1, run: () => chain().toggleHeading({ level: 1 }).run() },
    { id: 'heading2', label: l('二级标题', 'Heading 2'), icon: Heading2, checked: editorState.isHeading2, run: () => chain().toggleHeading({ level: 2 }).run() },
    { id: 'bold', label: l('加粗', 'Bold'), icon: Bold, checked: editorState.isBold, run: () => chain().toggleBold().run() },
    { id: 'italic', label: l('斜体', 'Italic'), icon: Italic, checked: editorState.isItalic, run: () => chain().toggleItalic().run() },
    { id: 'strike', label: l('删除线', 'Strikethrough'), icon: Strikethrough, checked: editorState.isStrike, run: () => chain().toggleStrike().run() },
    { id: 'highlight', label: l('高亮', 'Highlight'), icon: Highlighter, checked: editorState.isHighlight, run: () => chain().toggleHighlight({ color: '#fef3c7' }).run() },
    { id: 'bullet', label: l('无序列表', 'Bullet list'), icon: List, checked: editorState.isBulletList, run: () => chain().toggleBulletList().run() },
    { id: 'ordered', label: l('有序列表', 'Ordered list'), icon: ListOrdered, checked: editorState.isOrderedList, run: () => chain().toggleOrderedList().run() },
    { id: 'task', label: l('任务列表', 'Task list'), icon: ListChecks, checked: editorState.isTaskList, run: toggleTasks },
    { id: 'quote', label: l('引用', 'Quote'), icon: Quote, checked: editorState.isBlockquote, run: () => chain().toggleBlockquote().run() },
    { id: 'code', label: l('代码块', 'Code block'), icon: Code2, checked: editorState.isCodeBlock, run: () => chain().toggleCodeBlock().run() },
    { id: 'section', label: l('分区卡片', 'Section card'), icon: BookMarked, run: insertComponentBlock },
  ];
  const insertActions = [
    { id: 'math', label: l('公式', 'Math'), icon: Sigma, ref: mathButtonRef },
    { id: 'blockMath', label: l('独立公式', 'Block math'), icon: SquareSigma },
    { id: 'link', label: l('链接', 'Link'), icon: Link2, ref: linkButtonRef, active: editorState.isLink },
    { id: 'image', label: l('图片', 'Image'), icon: ImageIcon, ref: imageButtonRef },
  ] as const;
  const formatEntries: MenuEntry[] = [
    ...formatActions.map(({ id, label, checked, run }) => ({ id, label, checked, onSelect: () => { run(); } })),
    { type: 'separator', id: 'insert' },
    ...insertActions.map(({ id, label }) => ({ id, label, onSelect: () => openInputMenu(id) })),
  ];

  return (
    <div ref={toolbarRef} className="relative flex min-h-10 flex-wrap items-center gap-1 border-b border-[var(--pq-border)] bg-[var(--pq-surface)] px-3 py-1.5">
      <ToolbarButton title={l('撤销', 'Undo')} disabled={!editorState.canUndo} onClick={() => chain().undo().run()}>
        <Undo2 className="h-3.5 w-3.5" strokeWidth={1.8} />
      </ToolbarButton>
      <ToolbarButton title={l('重做', 'Redo')} disabled={!editorState.canRedo} onClick={() => chain().redo().run()}>
        <Redo2 className="h-3.5 w-3.5" strokeWidth={1.8} />
      </ToolbarButton>
      {compact ? (
        <IconButton
          size="sm"
          aria-haspopup="menu"
          aria-expanded={Boolean(moreAnchor)}
          aria-label={l('更多格式', 'More formatting')}
          title={l('更多格式', 'More formatting')}
          onClick={(event) => setMoreAnchor(event.currentTarget)}
        >
          <Ellipsis className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
        </IconButton>
      ) : formatActions.map(({ id, label, icon: Icon, checked, run }) => (
        <ToolbarButton key={id} title={label} active={checked} onClick={run}>
          <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
        </ToolbarButton>
      ))}
      {compact && moreAnchor && <Menu x={moreAnchor.getBoundingClientRect().left} y={moreAnchor.getBoundingClientRect().bottom}
        entries={formatEntries} keyboardAnchor={moreAnchor} onClose={() => setMoreAnchor(null)} />}
      <div ref={templateContainerRef} className="relative">
        <Button
          size="sm"
          aria-expanded={templateOpen}
          aria-haspopup="menu"
          onClick={() => {
            setInputMenu(null);
            setTableOpen(false);
            if (referencePickerOpen) closeReferencePicker();
            setTemplateOpen((open) => !open);
          }}
          title={l('插入模板', 'Insert template')}
        >
          <FileText className="h-3.5 w-3.5" strokeWidth={1.8} />
          <span>{l('模板', 'Template')}</span>
          <ChevronDown className="h-3 w-3" strokeWidth={1.8} />
        </Button>
        {templateOpen ? (
          <div className={cn("pq-note-toolbar-menu absolute top-9 z-30 w-64", compact ? "-left-20" : "left-0")}>
            {NOTE_TEMPLATES.map((template) => (
              <button key={template.id} type="button" onClick={() => insertTemplate(template)}>
                <FileText className="h-4 w-4" strokeWidth={1.8} />
                <span className="min-w-0">
                  <span className="block truncate">{l(template.label, template.labelEn)}</span>
                  <span className="block truncate text-[11px] font-normal text-[var(--pq-text-faint)]">
                    {l(template.description, template.descriptionEn)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div ref={referencePickerContainerRef} className="relative">
        <Button
          size="sm"
          aria-expanded={referencePickerOpen}
          aria-haspopup="dialog"
          onClick={() => {
            setInputMenu(null);
            setTableOpen(false);
            setTemplateOpen(false);
            onReferencePickerToggle?.();
          }}
          title={l('插入参考文献引用', 'Insert reference citation')}
        >
          <BookMarked className="h-3.5 w-3.5" strokeWidth={1.8} />
          <span>{l('引用', 'Citation')}</span>
          <ChevronDown className="h-3 w-3" strokeWidth={1.8} />
        </Button>
        {referencePickerOpen ? (
          <div className={cn("pq-note-toolbar-menu absolute top-9 z-30 w-72", compact ? "right-0" : "left-0")}>
            <div className="border-b border-[var(--pq-border-subtle)] p-2">
              <input
                autoFocus
                value={referenceQuery}
                onChange={(event) => setReferenceQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === 'Escape') closeReferencePicker();
                  if (event.key === 'Enter' && filteredReferencePapers[0]) {
                    event.preventDefault();
                    insertPaperReference(filteredReferencePapers[0]);
                  }
                }}
                placeholder={l('搜索文献标题或 ID', 'Search paper title or ID')}
                aria-label={l('搜索文献标题或 ID', 'Search paper title or ID')}
                className="pq-input h-8 w-full px-2 text-xs"
              />
            </div>
            <div className="max-h-56 overflow-y-auto">
              {filteredReferencePapers.length === 0 ? (
                <div className="px-3 py-2 text-xs text-[var(--pq-text-faint)]">{l('没有匹配的文献', 'No matching papers')}</div>
              ) : filteredReferencePapers.map((paper) => (
                <button key={paper.id} type="button" onClick={() => insertPaperReference(paper)}>
                  <BookMarked className="h-4 w-4" strokeWidth={1.8} />
                  <span className="min-w-0">
                    <span className="block truncate">{paper.title || paper.id}</span>
                    <span className="block truncate text-[11px] font-normal text-[var(--pq-text-faint)]">
                      {paper.authors.map((author) => author.name).join(', ') || paper.year || paper.id}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <div className="border-t border-[var(--pq-border-subtle)] p-2">
              <div className="mb-2 flex items-center gap-1.5">
                <span className="text-[11px] text-[var(--pq-text-faint)]">{l('引用样式', 'Citation style')}</span>
                <div className="ml-auto flex gap-1">
                  {NOTE_CITATION_STYLE_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => onCitationStyleChange?.(option.id)}
                      className={cn(
                        'h-6 rounded px-1.5 text-[11px] transition',
                        citationStyle === option.id
                          ? 'bg-[var(--pq-accent-bg)] font-medium text-[var(--pq-accent)]'
                          : 'text-[var(--pq-text-faint)] hover:bg-[var(--pq-bg-secondary)] hover:text-[var(--pq-text)]',
                      )}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>
              <Button
                size="sm" className="w-full"
                onClick={insertReferenceList}
              >
                {l('插入/更新文末参考文献列表', 'Insert/update the reference list')}
              </Button>
              {referenceListHint ? (
                <div className="mt-1.5 px-1 text-[11px] text-[var(--pq-text-faint)]">{referenceListHint}</div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      <div className="relative">
        <ToolbarButton
          buttonRef={tableButtonRef}
          title={l('表格', 'Table')}
          active={tableOpen}
          ariaExpanded={tableOpen}
          onClick={toggleTableMenu}
        >
          <Table2 className="h-3.5 w-3.5" strokeWidth={1.8} />
        </ToolbarButton>
        {tableOpen && tableMenuPosition && typeof document !== 'undefined' ? createPortal(
          <div
            ref={tableMenuRef}
            className="fixed z-[10000] rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface)] p-2 shadow-[var(--pq-shadow-dialog)]"
            style={{ left: tableMenuPosition.left, top: tableMenuPosition.top, width: TABLE_MENU_WIDTH }}
          >
            <div className="mb-2 px-1 text-xs text-[var(--pq-text-muted)]">
              {tableSize.rows} x {tableSize.cols}
            </div>
            <div className="grid grid-cols-8 gap-1">
              {Array.from({ length: 64 }, (_, index) => {
                const row = Math.floor(index / 8) + 1;
                const col = (index % 8) + 1;
                const active = row <= tableSize.rows && col <= tableSize.cols;

                return (
                  <button
                    key={`${row}-${col}`}
                    type="button"
                    aria-label={l(`插入 ${row} x ${col} 表格`, `Insert ${row} by ${col} table`)}
                    onMouseEnter={() => setTableSize({ rows: row, cols: col })}
                    onFocus={() => setTableSize({ rows: row, cols: col })}
                    onClick={() => {
                      chain().insertTable({ rows: row, cols: col, withHeaderRow: true }).run();
                      setTableOpen(false);
                    }}
                    className={cn(
                      'h-5 w-5 rounded border transition',
                      active
                        ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-bg)]'
                        : 'border-[var(--pq-border)] bg-[var(--pq-bg-secondary)] hover:border-[var(--pq-border-strong)]',
                    )}
                  />
                );
              })}
            </div>
          </div>,
          document.body,
        ) : null}
      </div>
      {!compact && insertActions.map((action) => (
        <ToolbarButton key={action.id} buttonRef={'ref' in action ? action.ref : undefined}
          title={action.label} active={'active' in action && action.active} onClick={() => openInputMenu(action.id)}>
          <action.icon className="h-3.5 w-3.5" strokeWidth={1.8} />
        </ToolbarButton>
      ))}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          insertImageFilesIntoView(editor.view, files);
          event.currentTarget.value = '';
          setInputMenu(null);
        }}
      />
      {inputMenu ? (
        <form
          ref={inputMenuRef}
          className="absolute right-3 top-9 z-30 flex w-[min(320px,calc(100%-24px))] items-center gap-2 rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface)] p-2 shadow-[var(--pq-shadow-dialog)]"
          onSubmit={(event) => {
            event.preventDefault();
            submitInputMenu();
          }}
        >
          <input
            autoFocus
            value={inputMenu.value}
            onChange={(event) => setInputMenu({ ...inputMenu, value: event.target.value })}
            onKeyDown={(event) => {
              if (isImeComposing(event)) {
                if (event.key === 'Enter') event.preventDefault();
                return;
              }
              if (event.key === 'Escape') setInputMenu(null);
            }}
            placeholder={
              inputMenu.kind === 'link'
                ? l('输入链接地址', 'Enter link URL')
                : inputMenu.kind === 'image'
                  ? l('输入图片地址或本地 data URL', 'Enter an image URL or a local data URL')
                  : l('输入 LaTeX 公式', 'Enter a LaTeX formula')
            }
            aria-label={
              inputMenu.kind === 'link'
                ? l('输入链接地址', 'Enter link URL')
                : inputMenu.kind === 'image'
                  ? l('输入图片地址或本地 data URL', 'Enter an image URL or a local data URL')
                  : l('输入 LaTeX 公式', 'Enter a LaTeX formula')
            }
            className="pq-input h-8 min-w-0 flex-1 px-2 text-xs"
          />
          <Button type="submit" variant="primary" className="shrink-0">
            {l('插入', 'Insert')}
          </Button>
          {inputMenu.kind === 'image' ? (
            <Button
              className="shrink-0"
              onClick={() => imageInputRef.current?.click()}
            >
              {l('文件', 'File')}
            </Button>
          ) : null}
          <button
            type="button"
            className="pq-icon-button h-8 w-8 shrink-0"
            onClick={() => setInputMenu(null)}
            title={l('关闭', 'Close')}
            aria-label={l('关闭', 'Close')}
          >
            <X size={16} />
          </button>
        </form>
      ) : null}
    </div>
  );
}
