import { Dialog } from '../../ui/dialog';
import { Button } from '../../ui/button';
import { toast } from '../../ui/toast';
import { PageKindSelect } from './PageKindSelect';
import { NoteExportDialog } from './NoteExportDialog';
import { UnlinkedMentionsPanel } from './UnlinkedMentionsPanel';
import { TrashDrawer, VaultConflictDrawer } from './NoteDrawers';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Network,
  NotebookText,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  Plus,
  Search,
  RefreshCw,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  NOTE_CHANGED_EVENT,
  emitJumpToNoteAnchor,
  emitOpenLibraryPaper,
  type NoteChangedEventDetail,
} from '../../app/appEvents';
import { listAllLibraryPapers } from '../../services/library';
import { useLocaleText } from '../../i18n/uiLanguage';
import { noteDisplayTitle } from './notesDisplay';
import { useNotesStore } from '../../stores/useNotesStore';
import { normalizeNotePaperTarget } from './notePaperTarget';
import { useTabsStore, type NoteTab } from '../../stores/useTabsStore';
import type { LiteraturePaper } from '../../types/library';
import type { Note, NoteAnchor, NoteFolder } from '../../types/notes';
import * as notesService from '../../services/notes';
import {
  cancelNotesVaultAutoSync,
  createNoteFolder,
  deleteNoteFolder,
  listNoteFolders,
  renameNoteFolder,
  getNote,
  getNotesVaultSettings,
  syncNotesVaultNow,
  updateNotesVaultSettings,
  rebuildNotesIndex,
  getNotesIndexStatus,
  type NotesVaultSyncStats,
} from '../../services/notes';
import * as externalWrite from '../../services/externalWrite';
import {
  LIBRARY_SETTINGS_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
} from '../literature/libraryEvents';
import { isImeComposing } from '../../utils/ime';
import { selectDirectory } from '../../services/desktop';
import { loadSettings } from '../reader/readerShared';
import { useAppSettingsSnapshot } from '../../app/settings/useAppSettings';
import { shouldRunVaultAutoSync } from './notesQuickWins';
import { cn } from '../../utils/cn';
import { NoteEditor } from './NoteEditor';
import { NotesGraphView } from './NotesGraphView';
import type { PaperReferenceLocation } from './extensions/PaperReference';
import {
  copyTextToClipboard,
  NotesContextMenu,
  shouldUseNativeTextContextMenu,
  type NotesContextMenuEntry,
} from './NotesContextMenu';
import { extractOutline, noteContentToTiptap } from './notesTiptap';
import { countNotesInFolderTree } from './noteUtils';
import { resolveNoteAnchorLocation } from './noteAnchorLocation.ts';
import { extractNoteReferences } from './noteReferences';
import { confirmAction } from '../../ui/confirmHost';
import type { ExternalDeletedDirtyNoteDraft } from './noteExternalDeleteContract';

const PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL = Symbol.for('paperquay.pendingExternalDeleteDrafts');

function getPendingExternalDeleteDraft(noteId: string): ExternalDeletedDirtyNoteDraft | null {
  const map = (globalThis as Record<symbol, unknown>)[PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL] as
    | Map<string, ExternalDeletedDirtyNoteDraft>
    | undefined;
  return map?.get(noteId) ?? null;
}
import {
  UNTITLED_NOTE_TITLE,
  buildFolderDeleteConfirm,
  buildNotesIndexDoneMessage,
  buildNotesIndexProgressMessage,
  buildNotesIndexQueuedMessage,
  buildVaultRemovalConfirm,
  buildVaultSyncDeferredMessage,
  buildVaultSyncMessage,
  noteRecallLabel,
  noteErrorCode,
  noteErrorMessage,
} from './notesText';

const NOTE_FOLDERS_STORAGE_KEY = 'paperquay:note-folders:v1';
const NOTE_FOLDERS_MIGRATION_KEY = 'paperquay:note-folders-migrated:v1';
const UNCATEGORIZED_FOLDER_ID = '__uncategorized__';
const NOTE_DRAG_MIME = 'application/x-paperquay-note-id';
const NOTES_WORKSPACE_EDITOR_SOURCE_ID = 'paperquay:notes-workspace-editor';
const EXTERNAL_NOTE_WRITE_SOURCE_ID = 'external-write';
const EXTERNAL_LIBRARY_WRITE = externalWrite.EXTERNAL_LIBRARY_WRITE_EVENT ?? 'paperquay:external-library-write';
// 通过顶层 useExternalNoteSyncBridge 统一执行快照 diff、S10 脏草稿保护与阅读器侧栏同步。
const VAULT_SYNC_BRIDGE_EVENT = 'paperquay:external-notes-write';

function dispatchVaultSyncBridgeEvent() {
  window.dispatchEvent(
    new CustomEvent(VAULT_SYNC_BRIDGE_EVENT, {
      detail: {
        scope: 'notes',
        revision: 0,
        previousRevision: 0,
        at: Date.now(),
      },
    }),
  );
}

function hasNoteDragMime(dataTransfer: DataTransfer | null | undefined): boolean {
  const types = dataTransfer?.types;
  if (!types) return false;
  const maybeDomList = types as unknown as { contains?: (value: string) => boolean };
  if (typeof maybeDomList.contains === 'function') {
    return maybeDomList.contains(NOTE_DRAG_MIME);
  }
  return Array.from(types).includes(NOTE_DRAG_MIME);
}

type FolderEditDraft =
  | { kind: 'create'; parentId: string | null; value: string }
  | { kind: 'rename'; folderId: string; value: string };

function cleanFolderName(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 48);
}

// 旧版本把文件夹树存在 localStorage；入库后做一次性迁移（保留原 id，笔记的
// folderId 无需重映射），完成后写迁移标记，之后 localStorage 数据不再使用。
async function migrateLegacyNoteFolders() {
  if (typeof window === 'undefined') return;
  if (window.localStorage.getItem(NOTE_FOLDERS_MIGRATION_KEY)) return;

  let legacyFolders: Array<{ id: string; name: string; parentId: string | null }> = [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(NOTE_FOLDERS_STORAGE_KEY) || '[]');
    if (Array.isArray(parsed)) {
      legacyFolders = parsed
        .map((item): { id: string; name: string; parentId: string | null } | null => {
          if (!item || typeof item !== 'object') return null;
          const draft = item as { id?: unknown; name?: unknown; parentId?: unknown };
          const id = typeof draft.id === 'string' ? draft.id.trim() : '';
          const name = typeof draft.name === 'string' ? cleanFolderName(draft.name) : '';
          if (!id || !name) return null;
          return {
            id,
            name,
            parentId: typeof draft.parentId === 'string' && draft.parentId.trim()
              ? draft.parentId.trim()
              : null,
          };
        })
        .filter((item): item is { id: string; name: string; parentId: string | null } => Boolean(item));
    }
  } catch {
    legacyFolders = [];
  }

  try {
    const existing = await listNoteFolders();
    if (existing.length === 0 && legacyFolders.length > 0) {
      const knownIds = new Set(legacyFolders.map((folder) => folder.id));
      // 父文件夹必须先于子文件夹创建，否则后端的 parent 校验会失败。
      const pending = legacyFolders.map((folder) => ({
        ...folder,
        parentId: folder.parentId && knownIds.has(folder.parentId) ? folder.parentId : null,
      }));
      let guard = pending.length * 2;
      while (pending.length > 0 && guard > 0) {
        guard -= 1;
        const index = pending.findIndex(
          (folder) => !folder.parentId || !pending.some((item) => item.id === folder.parentId),
        );
        if (index < 0) break;
        const [folder] = pending.splice(index, 1);
        await createNoteFolder({ id: folder.id, name: folder.name, parentId: folder.parentId });
      }
    }
  } finally {
    window.localStorage.setItem(NOTE_FOLDERS_MIGRATION_KEY, String(Date.now()));
  }
}

function getFolderDescendantIds(folderId: string, folders: NoteFolder[]) {
  const result: string[] = [];
  const stack = folders.filter((folder) => folder.parentId === folderId).map((folder) => folder.id);

  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || result.includes(id)) continue;
    result.push(id);
    stack.push(...folders.filter((folder) => folder.parentId === id).map((folder) => folder.id));
  }

  return result;
}

function getFolderPath(folder: NoteFolder, folders: NoteFolder[]) {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const names = [folder.name];
  let parentId = folder.parentId;

  while (parentId) {
    const parent = byId.get(parentId);
    if (!parent) break;
    names.unshift(parent.name);
    parentId = parent.parentId;
  }

  return names.join(' / ');
}

function compareTreeNotes(left: Note, right: Note) {
  if (Boolean(left.isPinned) !== Boolean(right.isPinned)) {
    return left.isPinned ? -1 : 1;
  }

  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }

  return (left.title || UNTITLED_NOTE_TITLE).localeCompare(right.title || UNTITLED_NOTE_TITLE, 'zh-Hans-CN');
}

function groupNotesByDirectFolder(notes: Note[], folders: NoteFolder[]) {
  const knownFolderIds = new Set(folders.map((folder) => folder.id));
  const result = new Map<string | null, Note[]>();

  result.set(null, []);
  for (const folder of folders) {
    result.set(folder.id, []);
  }

  for (const note of notes) {
    const folderId = note.folderId && knownFolderIds.has(note.folderId) ? note.folderId : null;
    const folderNotes = result.get(folderId) ?? [];
    folderNotes.push(note);
    result.set(folderId, folderNotes);
  }

  for (const folderNotes of result.values()) {
    folderNotes.sort(compareTreeNotes);
  }

  return result;
}

function isNoteEventRecord(value: unknown): value is Note {
  if (!value || typeof value !== 'object') return false;
  const note = value as Partial<Note>;
  return typeof note.id === 'string' && typeof note.updatedAt === 'number';
}

function buildFolderChildren(folders: NoteFolder[]) {
  const children = new Map<string | null, NoteFolder[]>();

  for (const folder of folders) {
    const siblings = children.get(folder.parentId) ?? [];
    siblings.push(folder);
    children.set(folder.parentId, siblings);
  }

  for (const siblings of children.values()) {
    siblings.sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
  }

  return children;
}

interface FolderInlineEditorProps {
  depth: number;
  value: string;
  placeholder: string;
  mode: 'create' | 'rename';
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}

function FolderInlineEditor({
  depth,
  value,
  placeholder,
  mode,
  onChange,
  onCommit,
  onCancel,
}: FolderInlineEditorProps) {
  const l = useLocaleText();
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div
      className="flex items-center gap-1 py-0.5"
      style={{ paddingLeft: `${Math.min(depth * 12, 36)}px` }}
    >
      <span className="h-6 w-5 shrink-0" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 items-center gap-1 rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border-strong)] bg-[var(--pq-accent-bg)] px-1.5 py-1 shadow-[0_0_0_3px_var(--pq-accent-bg)]">
        {mode === 'create' ? (
          <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
        )}
        <input
          ref={inputRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              onCommit();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              onCancel();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          className="min-w-0 flex-1 bg-transparent text-xs font-medium text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
        />
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onCommit}
          className="pq-icon-button h-5 w-5 rounded"
          title={l('确认', 'Confirm')}
          aria-label={l('确认', 'Confirm')}
        >
          <Check className="h-3 w-3" strokeWidth={2} />
        </button>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onCancel}
          className="pq-icon-button h-5 w-5 rounded"
          title={l('取消', 'Cancel')}
          aria-label={l('取消', 'Cancel')}
        >
          <X className="h-3 w-3" strokeWidth={2} />
        </button>
      </div>
    </div>
  );
}

interface FolderNoteTreeItemProps {
  note: Note;
  depth: number;
  active: boolean;
  dragging: boolean;
  onSelect: (noteId: string) => void;
  onDragStart: (event: DragEvent<HTMLElement>, note: Note) => void;
  onDragEnd: () => void;
  onContextMenu: (event: MouseEvent, note: Note) => void;
}

function FolderNoteTreeItem({
  note,
  depth,
  active,
  dragging,
  onSelect,
  onDragStart,
  onDragEnd,
  onContextMenu,
}: FolderNoteTreeItemProps) {
  const l = useLocaleText();

  return (
    <article
      draggable
      data-dragging={dragging ? 'true' : 'false'}
      className={cn('group relative py-0.5 transition-opacity', dragging ? 'opacity-45' : '')}
      style={{ paddingLeft: `${Math.min(depth * 12 + 25, 72)}px` }}
      onDragStart={(event) => onDragStart(event, note)}
      onDragEnd={onDragEnd}
      onContextMenu={(event) => onContextMenu(event, note)}
    >
      <button
        type="button"
        onClick={() => onSelect(note.id)}
        className={cn(
          'relative flex w-full min-w-0 items-center gap-2 rounded-[var(--pq-radius-sm)] px-2 py-1.5 text-left text-xs transition',
          active
            ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
            : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
        )}
      >
        {active ? <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-[var(--pq-accent)]" /> : null}
        <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
        <span className="truncate font-medium">
          {noteDisplayTitle(note.title, l)}
        </span>
      </button>
    </article>
  );
}

interface FolderTreeItemProps {
  folder: NoteFolder;
  depth: number;
  childrenByParent: Map<string | null, NoteFolder[]>;
  notesByFolder: Map<string | null, Note[]>;
  activeFolderId: string | null;
  activeNoteId: string | null;
  expandedFolderIds: Set<string>;
  noteCounts: Map<string, number>;
  draggingNoteId: string | null;
  dragOverFolderId: string | null;
  folderEditDraft: FolderEditDraft | null;
  onSelect: (folderId: string) => void;
  onToggle: (folderId: string) => void;
  onNoteSelect: (noteId: string) => void;
  onNoteDragStart: (event: DragEvent<HTMLElement>, note: Note) => void;
  onNoteDragEnd: () => void;
  onNoteContextMenu: (event: MouseEvent, note: Note) => void;
  onFolderDragOver: (event: DragEvent<HTMLElement>, folder: NoteFolder) => void;
  onFolderDragLeave: (event: DragEvent<HTMLElement>, folder: NoteFolder) => void;
  onFolderDrop: (event: DragEvent<HTMLElement>, folder: NoteFolder) => void;
  onFolderEditChange: (value: string) => void;
  onFolderEditCommit: () => void;
  onFolderEditCancel: () => void;
  onContextMenu: (event: MouseEvent, folder: NoteFolder) => void;
}

function FolderTreeItem({
  folder,
  depth,
  childrenByParent,
  notesByFolder,
  activeFolderId,
  activeNoteId,
  expandedFolderIds,
  noteCounts,
  draggingNoteId,
  dragOverFolderId,
  folderEditDraft,
  onSelect,
  onToggle,
  onNoteSelect,
  onNoteDragStart,
  onNoteDragEnd,
  onNoteContextMenu,
  onFolderDragOver,
  onFolderDragLeave,
  onFolderDrop,
  onFolderEditChange,
  onFolderEditCommit,
  onFolderEditCancel,
  onContextMenu,
}: FolderTreeItemProps) {
  const l = useLocaleText();
  const children = childrenByParent.get(folder.id) ?? [];
  const directNotes = notesByFolder.get(folder.id) ?? [];
  const expanded = expandedFolderIds.has(folder.id);
  const active = activeFolderId === folder.id;
  const dragTarget = dragOverFolderId === folder.id;
  const renaming = folderEditDraft?.kind === 'rename' && folderEditDraft.folderId === folder.id;
  const creatingChild = folderEditDraft?.kind === 'create' && folderEditDraft.parentId === folder.id;
  const expandable = children.length > 0 || directNotes.length > 0 || creatingChild;

  return (
    <div>
      {renaming ? (
        <FolderInlineEditor
          depth={depth}
          value={folderEditDraft.value}
          placeholder={l('分类名称', 'Category name')}
          mode="rename"
          onChange={onFolderEditChange}
          onCommit={onFolderEditCommit}
          onCancel={onFolderEditCancel}
        />
      ) : (
        <div
          className="group flex items-center gap-1"
          style={{ paddingLeft: `${Math.min(depth * 12, 36)}px` }}
          onContextMenu={(event) => onContextMenu(event, folder)}
        >
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              if (expandable) onToggle(folder.id);
            }}
            className={cn(
              'flex h-6 w-5 shrink-0 items-center justify-center rounded-md text-[var(--pq-text-faint)] transition',
              expandable ? 'hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]' : 'opacity-0',
            )}
            aria-label={expanded ? l('折叠分类', 'Collapse category') : l('展开分类', 'Expand category')}
            disabled={!expandable}
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.8} />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.8} />
            )}
          </button>

          <button
            type="button"
            onClick={() => onSelect(folder.id)}
            onDragOver={(event) => onFolderDragOver(event, folder)}
            onDragLeave={(event) => onFolderDragLeave(event, folder)}
            onDrop={(event) => onFolderDrop(event, folder)}
            onDoubleClick={() => {
              if (expandable) onToggle(folder.id);
            }}
            className={cn(
              'flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-transparent px-2 py-1.5 text-xs transition',
              dragTarget
                ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                : '',
              active
                ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
            )}
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              {expanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
              )}
              <span className="truncate">{folder.name}</span>
            </span>
            <span className="shrink-0 text-[11px] text-[var(--pq-text-faint)]">
              {noteCounts.get(folder.id) ?? 0}
            </span>
          </button>
        </div>
      )}

      {(expanded || creatingChild) && (directNotes.length > 0 || children.length > 0 || creatingChild) ? (
        <div className="mt-0.5 space-y-0.5">
          {creatingChild ? (
            <FolderInlineEditor
              depth={depth + 1}
              value={folderEditDraft.value}
              placeholder={l('子分类名称', 'Subcategory name')}
              mode="create"
              onChange={onFolderEditChange}
              onCommit={onFolderEditCommit}
              onCancel={onFolderEditCancel}
            />
          ) : null}
          {directNotes.map((note) => (
            <FolderNoteTreeItem
              key={note.id}
              note={note}
              depth={depth + 1}
              active={note.id === activeNoteId}
              dragging={draggingNoteId === note.id}
              onSelect={onNoteSelect}
              onDragStart={onNoteDragStart}
              onDragEnd={onNoteDragEnd}
              onContextMenu={onNoteContextMenu}
            />
          ))}
          {children.map((child) => (
            <FolderTreeItem
              key={child.id}
              folder={child}
              depth={depth + 1}
              childrenByParent={childrenByParent}
              notesByFolder={notesByFolder}
              activeFolderId={activeFolderId}
              activeNoteId={activeNoteId}
              expandedFolderIds={expandedFolderIds}
              noteCounts={noteCounts}
              draggingNoteId={draggingNoteId}
              dragOverFolderId={dragOverFolderId}
              folderEditDraft={folderEditDraft}
              onSelect={onSelect}
              onToggle={onToggle}
              onNoteSelect={onNoteSelect}
              onNoteDragStart={onNoteDragStart}
              onNoteDragEnd={onNoteDragEnd}
              onNoteContextMenu={onNoteContextMenu}
              onFolderDragOver={onFolderDragOver}
              onFolderDragLeave={onFolderDragLeave}
              onFolderDrop={onFolderDrop}
              onFolderEditChange={onFolderEditChange}
              onFolderEditCommit={onFolderEditCommit}
              onFolderEditCancel={onFolderEditCancel}
              onContextMenu={onContextMenu}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

type WorkspaceContextMenu =
  | { kind: 'surface'; x: number; y: number }
  | { kind: 'note'; x: number; y: number; note: Note }
  | { kind: 'folder'; x: number; y: number; folder: NoteFolder };

function notePlainText(note: Note) {
  return note.contentText || note.content || note.excerpt || '';
}

function createNoteAnchorJumpRequestId() {
  return `note-anchor-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

function resolveNoteAnchorTargetPaperId(note: Note, anchor: NoteAnchor) {
  return normalizeNotePaperTarget(anchor.paperId || note.paperId || '');
}

function NotesRightPanel({
  note,
  papers,
  onOpenNote,
  onOpenPaper,
  onSelectHeading,
  onClose,
}: {
  note: Note | null;
  papers: LiteraturePaper[];
  onOpenNote: (noteId: string) => void;
  onOpenPaper: (paperId: string, location?: PaperReferenceLocation) => void;
  onSelectHeading?: (heading: { index: number; level: number; text: string }) => void;
  onClose: () => void;
}) {
  const l = useLocaleText();
  const outline = useMemo(() => extractOutline(noteContentToTiptap(note)), [note]);
  const references = useMemo(
    () => extractNoteReferences(noteContentToTiptap(note), note?.anchors ?? []),
    [note],
  );
  const paperById = useMemo(() => new Map(papers.map((paper) => [paper.id, paper])), [papers]);

  return (
    <aside aria-label={l('大纲与反向链接', 'Outline and backlinks')} className="pq-notes-right-panel flex h-full min-h-0 flex-col overflow-hidden border-l border-[var(--pq-border)] bg-[var(--pq-surface-1)]">
      <section className="border-b border-[var(--pq-border)] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
            {l('大纲', 'Outline')}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="pq-icon-button h-7 w-7"
            title={l('隐藏大纲', 'Hide outline')}
            aria-label={l('隐藏大纲', 'Hide outline')}
          >
            <PanelRightClose className="h-4 w-4" strokeWidth={1.8} />
          </button>
        </div>
        <div className="mt-3 space-y-1.5">
          {outline.length > 0 ? outline.map((item, index) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectHeading?.({ index, level: item.level, text: item.text })}
              title={item.text}
              className="block w-full truncate rounded-md px-2 py-1 text-left text-xs text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              style={{ paddingLeft: `${Math.min(22, 8 + (item.level - 1) * 10)}px` }}
            >
              {item.text}
            </button>
          )) : (
            <div className="px-2 py-1 text-xs text-[var(--pq-text-faint)]">
              {l('暂无大纲', 'No outline')}
            </div>
          )}
        </div>
      </section>

      <section className="border-b border-[var(--pq-border)] p-4">
        <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
          {l('参考文献', 'References')}
        </div>
        <div className="mt-3 space-y-2">
          {references.length > 0 ? references.map((entry, index) => {
            const paper = paperById.get(entry.paperId);
            const title = paper?.title || entry.label || entry.paperId;
            const meta = paper
              ? [
                  paper.authors.map((author) => author.name).filter(Boolean).join(', '),
                  paper.year ?? '',
                ].filter(Boolean).join(' · ')
              : '';

            return (
              <div
                key={entry.paperId}
                className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2"
              >
                <button
                  type="button"
                  onClick={() => onOpenPaper(entry.paperId, entry.locations[0] ? {
                    anchorId: entry.locations[0].anchorId,
                    blockId: entry.locations[0].blockId,
                    pageIndex: entry.locations[0].pageIndex,
                    sourceType: entry.locations[0].sourceType,
                  } : undefined)}
                  className="block w-full text-left"
                  title={l('打开文献', 'Open paper')}
                >
                  <div className="text-xs font-semibold text-[var(--pq-text)]">
                    <span className="mr-1.5 text-[var(--pq-text-faint)]">[{index + 1}]</span>
                    {title}
                  </div>
                  {meta ? (
                    <div className="mt-0.5 truncate text-[11px] text-[var(--pq-text-muted)]">{meta}</div>
                  ) : null}
                </button>
                {entry.locations.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {entry.locations.map((location, locationIndex) => (
                      <button
                        key={`${location.anchorId ?? ''}-${location.blockId ?? ''}-${location.pageIndex ?? ''}-${locationIndex}`}
                        type="button"
                        onClick={() => onOpenPaper(entry.paperId, {
                          anchorId: location.anchorId,
                          blockId: location.blockId,
                          pageIndex: location.pageIndex,
                          sourceType: location.sourceType,
                        })}
                        className="rounded-full border border-[var(--pq-border)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent)] hover:text-[var(--pq-accent)]"
                        title={l('跳转到引用位置', 'Jump to citation')}
                      >
                        {location.pageIndex !== null
                          ? l(`第 ${location.pageIndex + 1} 页`, `Page ${location.pageIndex + 1}`)
                          : l('定位', 'Location')}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          }) : (
            <div className="px-2 py-1 text-xs text-[var(--pq-text-faint)]">
              {l('暂无参考文献，使用 @ 或工具栏「引用」插入', 'No references yet. Use @ or the Cite button in the toolbar.')}
            </div>
          )}
        </div>
      </section>

      <section className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
          {l('反向链接', 'Backlinks')}
        </div>
        <div className="mt-3 space-y-2">
          {note?.backlinks?.length ? note.backlinks.map((backlink) => (
            <button
              key={`${backlink.sourceNoteId}-${backlink.targetNoteId}`}
              type="button"
              onClick={() => onOpenNote(backlink.sourceNoteId)}
              className="block w-full rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-left transition hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-bg-secondary)]"
            >
              <div className="truncate text-xs font-semibold text-[var(--pq-text)]">
                {backlink.sourceTitle}
              </div>
              {backlink.sourceExcerpt ? (
                <div className="mt-1 line-clamp-2 text-[11px] leading-4 text-[var(--pq-text-muted)]">
                  {backlink.sourceExcerpt}
                </div>
              ) : null}
            </button>
          )) : (
            <div className="px-2 py-1 text-xs text-[var(--pq-text-faint)]">
              {l('暂无反向链接', 'No backlinks')}
            </div>
          )}
        </div>
        {note && <UnlinkedMentionsPanel key={note.id} note={note} onOpenNote={onOpenNote} />}
      </section>
    </aside>
  );
}

/**
 * 定时同步的调度 hook。
 *
 * 设置来自应用唯一的设置文档缓存（useAppSettingsSnapshot）：开启/关闭或修改间隔
 * 会触发重渲染，但 effect 只依赖 enabled + intervalMinutes，所以无关设置变更不会
 * 重置倒计时。关闭或改间隔时 effect cleanup 会立刻 clearInterval，再按新值重新挂载。
 * 设置文档尚未 hydrate 时退回旧的 localStorage 快照，保持迁移前行为。
 *
 * 导出供 tests/vaultAutosyncReactivity.test.mjs 以假定时器验证订阅/重挂载语义。
 */
export function useVaultAutoSyncSchedule({
  loadNotes,
  refreshFolders,
  lastRunAtRef,
  onConflict,
}: {
  loadNotes: () => Promise<void> | void;
  refreshFolders: () => Promise<void> | void;
  lastRunAtRef: { current: number | null };
  onConflict?: (stats: NotesVaultSyncStats) => void;
}) {
  const l = useLocaleText();
  const appSettings = useAppSettingsSnapshot();
  const legacySettings = useMemo(() => (appSettings ? null : loadSettings()), [appSettings]);
  const enabled = appSettings
    ? appSettings.settings.notesVaultAutoSyncEnabled
    : Boolean(legacySettings?.notesVaultAutoSyncEnabled);
  const intervalMinutes = appSettings
    ? appSettings.settings.notesVaultAutoSyncIntervalMinutes
    : (legacySettings?.notesVaultAutoSyncIntervalMinutes ?? 30);

  useEffect(() => {
    if (!enabled) return undefined;

    let cancelled = false;
    let pausedForUnauthorizedKey: string | null = null;

    const runVaultSync = async () => {
      let currentVaultKey: string | null = null;
      try {
        const vault = await getNotesVaultSettings();
        if (!vault.dir) {
          pausedForUnauthorizedKey = null;
          return;
        }
        // 升级后目录未授权时暂停后台重试，待用户重新选择或更新 vault 目录后再恢复。
        currentVaultKey = `${vault.dir}\0${vault.updatedAtMs ?? 0}`;
        if (pausedForUnauthorizedKey === currentVaultKey) return;
        if (!shouldRunVaultAutoSync({
          now: Date.now(),
          lastRunAt: lastRunAtRef.current,
          intervalMinutes,
        })) return;
        lastRunAtRef.current = Date.now();
        const stats = await syncNotesVaultNow({ background: true });
        if (!cancelled && stats?.conflicts) {
          toast.error(buildVaultSyncMessage(stats, l));
          onConflict?.(stats);
        }
        if (!cancelled && stats?.removalConfirmationRequired) {
          toast(buildVaultSyncDeferredMessage(stats, stats.pendingRemovals ?? 0, l));
        }
        pausedForUnauthorizedKey = null;
        if (!cancelled) {
          await loadNotes();
          await refreshFolders();
        }
      } catch (error) {
        if (noteErrorCode(error) === 'NOTE_VAULT_UNAUTHORIZED' && currentVaultKey) {
          pausedForUnauthorizedKey = currentVaultKey;
        }
        if (!cancelled) toast.error(noteErrorMessage(error, l));
      }
    };

    const timer = window.setInterval(() => void runVaultSync(), intervalMinutes * 60_000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
      // 关闭自动同步或改间隔时中断仍在跑的调度器同步；cleanup 不能 await，
      // 只发起取消请求，主进程按 background 标记终止本轮并保留 manifest。
      void cancelNotesVaultAutoSync();
    };
  }, [enabled, intervalMinutes, l, lastRunAtRef, loadNotes, onConflict, refreshFolders]);
}

/**
 * 笔记列表 / 编辑区的空态。导出供 i18n 渲染用例直接断言英文界面文案。
 */
export function NotesEmptyState({ variant }: { variant: 'list' | 'editor' }) {
  const l = useLocaleText();

  if (variant === 'list') {
    return (
      <div className="mt-2 rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] px-3 py-4 text-center text-xs text-[var(--pq-text-faint)]">
        {l('暂无笔记', 'No notes yet')}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 rounded-[var(--pq-radius-md)] border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 text-center">
      <NotebookText className="h-6 w-6 text-[var(--pq-text-faint)]" strokeWidth={1.6} />
      <div className="text-sm font-medium text-[var(--pq-text-muted)]">
        {l('未选择笔记', 'No note selected')}
      </div>
      <p className="max-w-sm text-xs leading-5 text-[var(--pq-text-faint)]">
        {l(
          '从左侧新建笔记，或同步 Markdown vault 后开始整理。',
          'Create a note from the sidebar, or sync a Markdown vault to get started.',
        )}
      </p>
    </div>
  );
}

export function NotesWorkspace({ workspaceActive = true }: { workspaceActive?: boolean }) {
  const l = useLocaleText();
  const {
    notes,
    tags,
    activeNoteId,
    search,
    pageKind,
    setPageKind,
    channels,
    tag,
    loading,
    saving,
    error,
    setActiveNoteId,
    setSearch,
    setTag,
    loadNotes,
    refreshTags,
    createWorkspaceNote,
    updateWorkspaceNote,
    deleteWorkspaceNote,
  } = useNotesStore();
  const [papers, setPapers] = useState<LiteraturePaper[]>([]);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 1120);
  const [rightPanelOpen, setRightPanelOpen] = useState(!narrow);
  const [flat, setFlat] = useState(false);
  const [trashGeneration, setTrashGeneration] = useState(0);
  const [conflicts, setConflicts] = useState<NotesVaultSyncStats | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const outlineTrigger = useRef<HTMLButtonElement>(null);
  const closeRightPanel = () => {
    setRightPanelOpen(false);
    window.requestAnimationFrame(() => outlineTrigger.current?.focus());
  };
  useEffect(() => {
    const element = workspaceRef.current;
    const resize = () => {
      const next = (element?.clientWidth || window.innerWidth) <= 1120;
      if (next !== narrow) {
        setNarrow(next);
        setRightPanelOpen(!next);
      }
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    if (element) observer?.observe(element);
    window.addEventListener('resize', resize);
    resize();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [narrow]);
  const [mainView, setMainView] = useState<'editor' | 'graph'>('editor');
  const [contextMenu, setContextMenu] = useState<WorkspaceContextMenu | null>(null);
  const [folders, setFolders] = useState<NoteFolder[]>([]);
  const [vaultSyncing, setVaultSyncing] = useState(false);
  const [vaultMessage, setVaultMessage] = useState<string | null>(null);
  const [indexRebuilding, setIndexRebuilding] = useState(false);
  const indexPollingRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const indexMountedRef = useRef(false);
  useEffect(() => {
    indexMountedRef.current = true;
    return () => {
      indexMountedRef.current = false;
      if (indexPollingRef.current) clearTimeout(indexPollingRef.current);
    };
  }, []);

  async function handleIndexRebuild() {
    setIndexRebuilding(true);
    try {
      const result = await rebuildNotesIndex();
      if (!indexMountedRef.current) return;
      if (result.warning) {
        // 后端 warning 可能是原始错误/中文，不直接渲染；给出可行动的双语提示。
        setVaultMessage(l('笔记索引未能启动，请稍后重试。', 'Note index could not start. Try again later.'));
        setIndexRebuilding(false);
        return;
      }
      setVaultMessage(buildNotesIndexQueuedMessage(result.queued, l));
      if (!result.queued) { setIndexRebuilding(false); return; }
      const poll = async () => {
        try {
          const status = await getNotesIndexStatus();
          if (!indexMountedRef.current) return;
          if (status.running) {
            setVaultMessage(buildNotesIndexProgressMessage(status, l));
            indexPollingRef.current = setTimeout(() => void poll(), 1000);
          } else {
            setIndexRebuilding(false);
            setVaultMessage(buildNotesIndexDoneMessage(status, l));
          }
        } catch (error) {
          if (!indexMountedRef.current) return;
          setIndexRebuilding(false);
          setVaultMessage(noteErrorMessage(error, l));
        }
      };
      indexPollingRef.current = setTimeout(() => void poll(), 1000);
    } catch (error) {
      if (!indexMountedRef.current) return;
      setIndexRebuilding(false);
      setVaultMessage(noteErrorMessage(error, l));
    }
  }
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(() => new Set());
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);
  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [folderEditDraft, setFolderEditDraft] = useState<FolderEditDraft | null>(null);
  const [pendingHeadingJump, setPendingHeadingJump] = useState<{
    noteId: string;
    requestId: string;
    index: number;
    level: number;
    text: string;
  } | null>(null);
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const openNoteTab = useTabsStore((state) => state.openNoteTab);
  const updateNoteTabTitle = useTabsStore((state) => state.updateNoteTabTitle);
  const setNoteTabExternalUpdate = useTabsStore((state) => state.setNoteTabExternalUpdate);

  const activeNoteTab = useMemo(
    () =>
      tabs.find((tab): tab is NoteTab => tab.id === activeTabId && tab.type === 'note') ??
      null,
    [activeTabId, tabs],
  );

  const activeNoteTargetId = activeNoteTab?.noteId ?? activeNoteId;
  // 搜索/标签过滤会把当前笔记排除在 notes 列表之外；编辑器仍应保持绑定，
  // 用最近一次加载到的完整记录兜底，而不是退回 notes[0]。
  const [pinnedActiveNote, setPinnedActiveNote] = useState<Note | null>(null);
  const activeNote = useMemo(() => {
    const matched = notes.find((note) => note.id === activeNoteTargetId) ?? null;

    if (pinnedActiveNote && pinnedActiveNote.id === activeNoteTargetId &&
        (!matched || pinnedActiveNote.updatedAt > matched.updatedAt)) return pinnedActiveNote;
    return matched;
  }, [activeNoteTargetId, notes, pinnedActiveNote]);

  useEffect(() => {
    const matched = notes.find((note) => note.id === activeNoteTargetId) ?? null;

    if (matched) {
      setPinnedActiveNote((current) => current?.id === matched.id && current.updatedAt > matched.updatedAt ? current : matched);
    }
  }, [activeNoteTargetId, notes]);

  useEffect(() => {
    if (!activeNoteTab || activeNote || loading) return;
    let cancelled = false;
    void getNote(activeNoteTab.noteId).then((item) => {
      if (cancelled) return;
      if (item) {
        setPinnedActiveNote(item);
        return;
      }
      // S10：若该标签页的笔记被外部删除但保留了未保存脏草稿，构造草稿态 Note 供编辑器展示冲突条。
      const pendingDraft = getPendingExternalDeleteDraft(activeNoteTab.noteId);
      if (pendingDraft) {
        const contentJson = pendingDraft.contentJson && typeof pendingDraft.contentJson === 'object'
          ? pendingDraft.contentJson as Note['contentJson']
          : { type: 'doc', content: [] };
        setPinnedActiveNote({
          id: pendingDraft.noteId,
          paperId: 'global-notes',
          type: 'standalone',
          pageKind: null,
          title: pendingDraft.title,
          content: '',
          contentJson,
          contentHtml: '',
          contentText: '',
          aiChatMessageIds: [],
          anchors: [],
          tags: [],
          color: '#fef3c7',
          createdAt: pendingDraft.deletedAt,
          updatedAt: pendingDraft.deletedAt,
          linkedNoteIds: [],
          linkedPaperIds: [],
          folderId: null,
          wordCount: 0,
          isPinned: false,
          isFavorite: false,
        });
      }
    }).catch((error) => {
      if (!cancelled) toast.error(noteErrorMessage(error, l));
    });
    return () => { cancelled = true; };
  }, [activeNote, activeNoteTab, l, loading]);

  /**
   * 笔记被外部删除后必须解除绑定：清掉 pin、活动 id 与标签页，
   * 否则 pin 兜底会让编辑器继续显示已经不存在的笔记。
   * S10：若该笔记处于外部删除脏草稿冲突保护中，严禁在此解绑或关闭标签页。
   */
  const handleDeletedNote = useCallback((noteId: string) => {
    if (getPendingExternalDeleteDraft(noteId)) {
      return;
    }
    setNoteTabExternalUpdate(noteId, false);
    setPinnedActiveNote((current) => (current?.id === noteId ? null : current));

    const notesState = useNotesStore.getState();
    if (notesState.activeNoteId === noteId) {
      notesState.setActiveNoteId(null);
    }
    useTabsStore.getState().closeTab(`note:${noteId}`);
  }, [setNoteTabExternalUpdate]);

  const childrenByParent = useMemo(() => buildFolderChildren(folders), [folders]);
  const notesByFolder = useMemo(() => groupNotesByDirectFolder(notes, folders), [folders, notes]);
  // 一次遍历算出未分类 + 每个 folder 的后代计数（旧实现每个 folder 过滤一遍，
  // 5000 条笔记时是 O(folders × notes)）。计数语义与原先逐 folder 过滤完全一致。
  const { uncategorizedCount, folderCounts: folderNoteCounts } = useMemo(
    () => countNotesInFolderTree(notes, folders),
    [folders, notes],
  );
  const creatingRootFolder = folderEditDraft?.kind === 'create' && folderEditDraft.parentId === null;
  const uncategorizedExpanded = expandedFolderIds.has(UNCATEGORIZED_FOLDER_ID);

  const refreshFolders = useCallback(async () => {
    try {
      setFolders(await listNoteFolders());
    } catch {
      setFolders([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await migrateLegacyNoteFolders();
      if (cancelled) return;
      try {
        setFolders(await listNoteFolders());
      } catch {
        setFolders([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // S9：Vault 定时自动同步已提升至 App.tsx 顶层（与 mountNotes 懒加载解耦）；
  // 这里仅订阅顶层广播的冲突结果，以便已挂载的 NotesWorkspace 打开冲突抽屉。
  useEffect(() => {
    const handleVaultAutoSyncConflicts = (event: Event) => {
      const detail = (event as CustomEvent<NotesVaultSyncStats>).detail;
      if (detail?.conflicts) {
        setConflicts(detail);
      }
    };
    window.addEventListener('paperquay:vault-auto-sync-conflicts', handleVaultAutoSyncConflicts);
    return () => {
      window.removeEventListener('paperquay:vault-auto-sync-conflicts', handleVaultAutoSyncConflicts);
    };
  }, []);

  useEffect(() => {
    if (!activeFolderId || activeFolderId === UNCATEGORIZED_FOLDER_ID) return;
    if (!folders.some((folder) => folder.id === activeFolderId)) {
      setActiveFolderId(null);
    }
  }, [activeFolderId, folders]);

  const openRequest = useRef(0);
  const openNote = useCallback(async (noteId: string, heading?: string) => {
    const token = ++openRequest.current;
    try {
      const note = notes.find((item) => item.id === noteId) ?? await getNote(noteId);
      if (token !== openRequest.current || !note) return;
      setPendingHeadingJump(heading ? {
        noteId, text: heading, index: -1, level: 0, requestId: `wiki-${token}`,
      } : null);
      setPinnedActiveNote(note);
      setActiveNoteId(noteId);
      openNoteTab(note.id, noteDisplayTitle(note.title, l));
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    }
  }, [l, notes, openNoteTab, setActiveNoteId]);

  const handleVaultSync = useCallback(async () => {
    if (vaultSyncing) return;
    setVaultSyncing(true);
    setVaultMessage(null);
    try {
      const settings = await getNotesVaultSettings();
      if (!settings.dir) {
        const dir = await selectDirectory(l('选择笔记 vault 目录（可指向 Obsidian 库）', 'Choose a notes vault folder (an Obsidian vault works too)'));
        if (!dir) {
          setVaultMessage(l('未选择 vault 目录', 'No vault folder selected'));
          return;
        }
        await updateNotesVaultSettings({ dir });
      }
      let stats: NotesVaultSyncStats;
      try {
        stats = await syncNotesVaultNow();
      } catch (syncError) {
        const code = noteErrorCode(syncError);
        if (code !== 'NOTE_VAULT_UNAUTHORIZED' && code !== 'VAULT_DIR_NOT_FOUND') {
          throw syncError;
        }
        const dir = await selectDirectory(
          l(
            '重新授权或更换笔记 vault 目录（可指向原目录或 Obsidian 库）',
            'Re-authorize or change the notes vault folder (you can pick the same folder or an Obsidian vault)',
          ),
        );
        if (!dir) {
          setVaultMessage(noteErrorMessage(syncError, l));
          return;
        }
        await updateNotesVaultSettings({ dir });
        stats = await syncNotesVaultNow();
      }
      if (stats.removalConfirmationRequired) {
        const pendingRemovals = stats.pendingRemovals ?? 0;
        const confirmed = await confirmAction(buildVaultRemovalConfirm(pendingRemovals, l));
        if (!confirmed) {
          setVaultMessage(buildVaultSyncDeferredMessage(stats, pendingRemovals, l));
          dispatchVaultSyncBridgeEvent();
          return;
        }
        stats = await syncNotesVaultNow({ confirmRemoval: true });
      }
      if (stats.conflicts) setConflicts(stats);
      setVaultMessage(buildVaultSyncMessage(stats, l));
      dispatchVaultSyncBridgeEvent();
    } catch (error) {
      setVaultMessage(noteErrorMessage(error, l));
    } finally {
      setVaultSyncing(false);
    }
  }, [l, vaultSyncing]);

  const toggleFolder = useCallback((folderId: string) => {
    setExpandedFolderIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  }, []);

  const selectFolder = useCallback((folderId: string | null) => {
    setActiveFolderId(folderId);
    setTag(null);
  }, [setTag]);

  const startCreateFolder = useCallback((parentId: string | null = null) => {
    setFolderEditDraft({ kind: 'create', parentId, value: '' });
    if (parentId) {
      setExpandedFolderIds((current) => new Set(current).add(parentId));
    }
  }, []);

  const startRenameFolder = useCallback((folder: NoteFolder) => {
    setFolderEditDraft({ kind: 'rename', folderId: folder.id, value: folder.name });
  }, []);

  const updateFolderEditValue = useCallback((value: string) => {
    setFolderEditDraft((current) => current ? { ...current, value } : current);
  }, []);

  const cancelFolderEdit = useCallback(() => {
    setFolderEditDraft(null);
  }, []);

  const commitFolderEdit = useCallback(() => {
    if (!folderEditDraft) return;

    const name = cleanFolderName(folderEditDraft.value);
    if (!name) {
      setFolderEditDraft(null);
      return;
    }

    const draft = folderEditDraft;
    setFolderEditDraft(null);

    if (draft.kind === 'create') {
      void createNoteFolder({ name, parentId: draft.parentId })
        .then((folder) => {
          setFolders((current) => [...current, folder]);
          setActiveFolderId(folder.id);
          setTag(null);
          if (draft.parentId) {
            setExpandedFolderIds((current) => new Set(current).add(draft.parentId as string));
          }
        })
        .catch((error) => toast.error(noteErrorMessage(error, l)));
    } else {
      void renameNoteFolder(draft.folderId, name)
        .then((folder) => {
          setFolders((current) =>
            current.map((item) => (item.id === folder.id ? folder : item)),
          );
        })
        .catch((error) => toast.error(noteErrorMessage(error, l)));
    }
  }, [folderEditDraft, l, setTag]);

  const deleteFolder = useCallback(async (folder: NoteFolder) => {
    const removedIds = new Set([folder.id, ...getFolderDescendantIds(folder.id, folders)]);
    const hasNotes = notes.some((note) => note.folderId && removedIds.has(note.folderId));

    const confirmed = await confirmAction(buildFolderDeleteConfirm(folder.name, hasNotes, l));

    if (!confirmed) return;

    const previousActiveNoteId = activeNoteId;
    setFolders((current) => current.filter((item) => !removedIds.has(item.id)));
    setExpandedFolderIds((current) => {
      const next = new Set(current);
      for (const id of removedIds) next.delete(id);
      return next;
    });
    if (activeFolderId && removedIds.has(activeFolderId)) {
      setActiveFolderId(null);
    }
    setFolderEditDraft((current) => {
      if (!current) return current;
      if (current.kind === 'rename' && removedIds.has(current.folderId)) return null;
      if (current.kind === 'create' && current.parentId && removedIds.has(current.parentId)) return null;
      return current;
    });

    // 后端级联删除文件夹并把其中的笔记归入未分类；失败时回滚为重新拉取。
    void deleteNoteFolder(folder.id)
      .catch((error) => {
        toast.error(noteErrorMessage(error, l));
        return refreshFolders();
      })
      .finally(() => {
        if (previousActiveNoteId) setActiveNoteId(previousActiveNoteId);
        void loadNotes();
      });
  }, [activeFolderId, activeNoteId, folders, l, loadNotes, notes, refreshFolders, setActiveNoteId]);

  useEffect(() => {
    if (!activeNoteTab) {
      return;
    }

    if (activeNoteTab.noteId !== activeNoteId) {
      setActiveNoteId(activeNoteTab.noteId);
    }
  }, [activeNoteId, activeNoteTab, setActiveNoteId]);

  useEffect(() => {
    if (activeNote) {
      updateNoteTabTitle(activeNote.id, noteDisplayTitle(activeNote.title, l));
    }
  }, [activeNote, l, updateNoteTabTitle]);

  // 文献候选用于笔记里的文献引用/锚点跳转：首次激活加载，并随文库变更事件和重新激活刷新。
  const notesPapersDirtyRef = useRef(true);
  const papersRequestGenerationRef = useRef(0);

  const refreshPapers = useCallback(async () => {
    const generation = papersRequestGenerationRef.current + 1;
    papersRequestGenerationRef.current = generation;
    try {
      const loaded = await listAllLibraryPapers({ sortBy: 'updatedAt', sortDirection: 'desc' });
      if (papersRequestGenerationRef.current !== generation) return;
      notesPapersDirtyRef.current = false;
      setPapers(loaded);
    } catch {
      if (papersRequestGenerationRef.current !== generation) return;
      notesPapersDirtyRef.current = true;
    }
  }, []);

  useEffect(() => {
    if (!workspaceActive) {
      notesPapersDirtyRef.current = true;
      return;
    }
    if (!notesPapersDirtyRef.current) return;
    void refreshPapers();
  }, [refreshPapers, workspaceActive]);

  useEffect(() => {
    const libraryEvents = [
      NATIVE_PAPER_UPDATED_EVENT,
      EXTERNAL_LIBRARY_WRITE,
      LIBRARY_SETTINGS_UPDATED_EVENT,
      'paperquay:native-summary-updated',
    ];
    const handleLibraryChange = () => {
      notesPapersDirtyRef.current = true;
      if (workspaceActive) {
        void refreshPapers();
      }
    };

    for (const eventName of libraryEvents) {
      window.addEventListener(eventName, handleLibraryChange);
    }
    return () => {
      for (const eventName of libraryEvents) {
        window.removeEventListener(eventName, handleLibraryChange);
      }
    };
  }, [refreshPapers, workspaceActive]);

  const filterKey = `${search}\0${tag ?? ''}\0${pageKind ?? ''}`;
  const lastFilterKeyRef = useRef<string | null>(null);

  useEffect(() => {
    void loadNotes();
    void refreshTags();
  }, [loadNotes, refreshTags]);

  useEffect(() => {
    if (lastFilterKeyRef.current === null) {
      lastFilterKeyRef.current = filterKey;
      return undefined;
    }
    if (lastFilterKeyRef.current === filterKey) {
      return undefined;
    }
    lastFilterKeyRef.current = filterKey;
    const timer = window.setTimeout(() => {
      void loadNotes();
    }, 220);

    return () => window.clearTimeout(timer);
  }, [filterKey, loadNotes]);

  const filterActive = Boolean(search.trim() || tag || pageKind);
  const [unfilteredNoteCatalog, setUnfilteredNoteCatalog] = useState<Array<{ id: string; title: string }>>([]);
  const catalogSeededRef = useRef(false);

  useEffect(() => {
    if (filterActive) return;
    catalogSeededRef.current = true;
    setUnfilteredNoteCatalog(notes.map((item) => ({ id: item.id, title: item.title })));
  }, [filterActive, notes]);

  useEffect(() => {
    if (!filterActive || catalogSeededRef.current) return undefined;
    if (typeof notesService.listAllNotes !== 'function') return undefined;
    let cancelled = false;
    void notesService.listAllNotes({})
      .then((allNotes) => {
        if (cancelled) return;
        catalogSeededRef.current = true;
        setUnfilteredNoteCatalog(allNotes.map((item) => ({ id: item.id, title: item.title })));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [filterActive]);

  const editorNotes = useMemo<Note[]>(() => {
    if (!filterActive || unfilteredNoteCatalog.length === 0) return notes;
    const existingIds = new Set(notes.map((item) => item.id));
    const extras: Note[] = [];
    for (const entry of unfilteredNoteCatalog) {
      if (existingIds.has(entry.id)) continue;
      extras.push({
        id: entry.id,
        paperId: 'global-notes',
        type: 'standalone',
        pageKind: null,
        title: entry.title,
        content: '',
        contentJson: { type: 'doc', content: [] },
        contentHtml: '',
        contentText: '',
        aiChatMessageIds: [],
        anchors: [],
        tags: [],
        color: '#fef3c7',
        createdAt: 0,
        updatedAt: 0,
        linkedNoteIds: [],
        linkedPaperIds: [],
        folderId: null,
        wordCount: 0,
        isPinned: false,
        isFavorite: false,
      });
    }
    return extras.length > 0 ? [...notes, ...extras] : notes;
  }, [filterActive, notes, unfilteredNoteCatalog]);

  useEffect(() => {
    const handleNoteChanged = (event: Event) => {
      const detail = (event as CustomEvent<NoteChangedEventDetail>).detail;
      if (!detail?.noteId) return;

      // 文件夹增删改通过复用 NOTE_CHANGED_EVENT 广播（noteId 形如 folder:<id>）。
      if (detail.noteId.startsWith('folder:')) {
        window.setTimeout(() => {
          void refreshFolders();
          if (detail.sourceId !== EXTERNAL_NOTE_WRITE_SOURCE_ID) {
            void loadNotes();
          }
        }, 0);
        return;
      }

      if (detail.action === 'updated' || detail.action === 'created') {
        if (isNoteEventRecord(detail.note)) {
          const changedNote = detail.note;
          if (detail.action === 'updated') {
            updateNoteTabTitle(changedNote.id, noteDisplayTitle(changedNote.title, l));
          }
          setUnfilteredNoteCatalog((current) => {
            const exists = current.some((entry) => entry.id === changedNote.id);
            if (!exists) return [...current, { id: changedNote.id, title: changedNote.title }];
            return current.map((entry) => (
              entry.id === changedNote.id && entry.title !== changedNote.title
                ? { id: changedNote.id, title: changedNote.title }
                : entry
            ));
          });
        }
        // 「外部更新」标记由当前编辑器在比较版本/签名后通过
        // onExternalUpdateChange 设置；这里不再把所有同 id 标签一并标脏。
      }

      if (detail.action === 'deleted') {
        setTrashGeneration((value) => value + 1);
        setUnfilteredNoteCatalog((current) => current.filter((entry) => entry.id !== detail.noteId));
        handleDeletedNote(detail.noteId);
      }

      // 自身工作区、同一 store 或顶层外部同步桥已刷新列表与标签，忽略回声避免重复全量拉取。
      if (
        detail.sourceId === NOTES_WORKSPACE_EDITOR_SOURCE_ID ||
        detail.sourceId === EXTERNAL_NOTE_WRITE_SOURCE_ID ||
        useNotesStore.getState().isOwnNoteChange?.(detail)
      ) {
        return;
      }

      window.setTimeout(() => {
        void loadNotes();
        void refreshTags();
      }, 0);
    };

    window.addEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
    return () => window.removeEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
  }, [handleDeletedNote, l, loadNotes, refreshFolders, refreshTags, updateNoteTabTitle]);

  const handleCreateNote = useCallback((targetFolderId: string | null = activeFolderId) => {
    const folderId =
      targetFolderId && targetFolderId !== UNCATEGORIZED_FOLDER_ID
        ? targetFolderId
        : null;

    void createWorkspaceNote({
      // 新建笔记不再把中文哨兵写进数据层，空标题由展示层本地化。
      title: '',
      contentText: '',
      tags: tag ? [tag] : [],
      pageKind,
      folderId,
    })
      .then((note) => {
        setPinnedActiveNote(note);
        openNoteTab(note.id, noteDisplayTitle(note.title, l));
      })
      .catch((error) => toast.error(noteErrorMessage(error, l)));
  }, [activeFolderId, createWorkspaceNote, l, openNoteTab, pageKind, tag]);

  const handleCreateNoteInCurrentFolder = useCallback(() => {
    handleCreateNote(activeFolderId);
  }, [activeFolderId, handleCreateNote]);

  const moveNoteToFolder = useCallback((noteId: string, folderId: string | null) => {
    const note = notes.find((item) => item.id === noteId);
    if (!note || (note.folderId ?? null) === folderId) return;

    void updateWorkspaceNote(noteId, { folderId })
      .catch((error) => toast.error(noteErrorMessage(error, l)));
  }, [l, notes, updateWorkspaceNote]);

  const handleNoteDragStart = useCallback((event: DragEvent<HTMLElement>, note: Note) => {
    setDraggingNoteId(note.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(NOTE_DRAG_MIME, note.id);
      event.dataTransfer.setData('text/plain', noteDisplayTitle(note.title, l));
    }
  }, [l]);

  const handleNoteDragEnd = useCallback(() => {
    setDraggingNoteId(null);
    setDragOverFolderId(null);
  }, []);

  const handleFolderDragOver = useCallback((event: DragEvent<HTMLElement>, folder: NoteFolder) => {
    if (!draggingNoteId && !hasNoteDragMime(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    setDragOverFolderId(folder.id);
    if ((childrenByParent.get(folder.id) ?? []).length > 0) {
      setExpandedFolderIds((current) => new Set(current).add(folder.id));
    }
  }, [childrenByParent, draggingNoteId]);

  const handleFolderDragLeave = useCallback((event: DragEvent<HTMLElement>, folder: NoteFolder) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOverFolderId((current) => (current === folder.id ? null : current));
    }
  }, []);

  const handleFolderDrop = useCallback((event: DragEvent<HTMLElement>, folder: NoteFolder) => {
    event.preventDefault();
    const noteId = event.dataTransfer?.getData(NOTE_DRAG_MIME) || draggingNoteId;
    setDraggingNoteId(null);
    setDragOverFolderId(null);
    if (!noteId) return;
    moveNoteToFolder(noteId, folder.id);
  }, [draggingNoteId, moveNoteToFolder]);

  const handleUncategorizedDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!draggingNoteId && !hasNoteDragMime(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    setDragOverFolderId(UNCATEGORIZED_FOLDER_ID);
  }, [draggingNoteId]);

  const handleUncategorizedDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOverFolderId((current) => (current === UNCATEGORIZED_FOLDER_ID ? null : current));
    }
  }, []);

  const handleUncategorizedDrop = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const noteId = event.dataTransfer?.getData(NOTE_DRAG_MIME) || draggingNoteId;
    setDraggingNoteId(null);
    setDragOverFolderId(null);
    if (!noteId) return;
    moveNoteToFolder(noteId, null);
  }, [draggingNoteId, moveNoteToFolder]);

  const handleOpenPaper = useCallback((paperId: string, location?: PaperReferenceLocation) => {
    const pageIndex = typeof location?.pageIndex === 'number' ? location.pageIndex : null;
    const hasPreciseLocation = Boolean(location && (location.blockId || pageIndex !== null));

    // 引用带有具体位置（润色锚点等）时直接跳到文献相应页/块，否则只打开文献。
    if (hasPreciseLocation && location && activeNote) {
      emitJumpToNoteAnchor({
        requestId: createNoteAnchorJumpRequestId(),
        targetPaperId: paperId.startsWith('native-library:') ? paperId : `native-library:${paperId}`,
        noteId: activeNote.id,
        noteTitle: activeNote.title,
        notePaperId: activeNote.paperId,
        anchorId: location.anchorId || `paper-ref:${paperId}`,
        anchorPaperId: paperId,
        anchorLabel: '',
        blockId: location.blockId ?? null,
        pageIndex,
        sourceType: location.sourceType ?? null,
      });
      return;
    }

    emitOpenLibraryPaper(paperId);
  }, [activeNote]);

  const handleJumpToNoteAnchor = useCallback((note: Note, anchor: NoteAnchor) => {
    // 与阅读器侧共用同一套位置推导：锚点缺少 blockId / pageIndex 时从 id 与页码标签还原。
    const location = resolveNoteAnchorLocation(anchor);

    emitJumpToNoteAnchor({
      requestId: createNoteAnchorJumpRequestId(),
      targetPaperId: resolveNoteAnchorTargetPaperId(note, anchor),
      noteId: note.id,
      noteTitle: note.title,
      notePaperId: note.paperId,
      anchorId: anchor.id,
      anchorPaperId: anchor.paperId,
      anchorLabel: anchor.label,
      blockId: location.blockId,
      pageIndex: location.pageIndex,
      previewText: anchor.excerpt || null,
      sourceType: anchor.source ?? null,
      pdfLocation: location.pdfLocation,
    });
  }, []);

  const openSurfaceContextMenu = (event: MouseEvent) => {
    if (shouldUseNativeTextContextMenu(event.target)) return;
    event.preventDefault();
    setContextMenu({ kind: 'surface', x: event.clientX, y: event.clientY });
  };

  const openNoteContextMenu = (event: MouseEvent, note: Note) => {
    if (shouldUseNativeTextContextMenu(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ kind: 'note', x: event.clientX, y: event.clientY, note });
  };

  const openFolderContextMenu = (event: MouseEvent, folder: NoteFolder) => {
    if (shouldUseNativeTextContextMenu(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ kind: 'folder', x: event.clientX, y: event.clientY, folder });
  };

  const confirmAndDeleteNote = useCallback(async (note: Note) => {
    const title = noteDisplayTitle(note.title, l);
    const confirmed = await confirmAction({
      title: l(`删除笔记「${title}」`, `Delete note "${title}"`),
      description: l(
        '笔记将移至回收站，可在 30 天内恢复。',
        'The note will move to Trash. You can restore it within 30 days.',
      ),
      confirmLabel: l('移至回收站', 'Move to Trash'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await deleteWorkspaceNote(note.id);
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    }
  }, [deleteWorkspaceNote, l]);

  const handleSelectOutlineHeading = useCallback((heading: { index: number; level: number; text: string }) => {
    setMainView('editor');
    if (!activeNote) return;
    setPendingHeadingJump({
      noteId: activeNote.id,
      requestId: `outline-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      ...heading,
    });
  }, [activeNote]);

  const folderPathById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, getFolderPath(folder, folders)])),
    [folders],
  );

  const contextMenuEntries = useMemo<NotesContextMenuEntry[]>(() => {
    if (!contextMenu) return [];

    if (contextMenu.kind === 'note') {
      const { note } = contextMenu;
      const contentText = notePlainText(note);
      const folderMoveEntries: NotesContextMenuEntry[] = [
        {
          id: 'move-note-uncategorized',
          label: l('移动到未分类', 'Move to Uncategorized'),
          disabled: !note.folderId,
          icon: <Folder className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => {
            void updateWorkspaceNote(note.id, { folderId: null })
              .catch((error) => toast.error(noteErrorMessage(error, l)));
          },
        },
        ...folders.map((folder): NotesContextMenuEntry => ({
          id: `move-note-${folder.id}`,
          label: l(`移动到 ${getFolderPath(folder, folders)}`, `Move to ${getFolderPath(folder, folders)}`),
          disabled: note.folderId === folder.id,
          icon: <Folder className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => {
            void updateWorkspaceNote(note.id, { folderId: folder.id })
              .catch((error) => toast.error(noteErrorMessage(error, l)));
          },
        })),
      ];

      return [
        {
          id: 'open-note',
          label: l('打开笔记', 'Open note'),
          tone: 'accent',
          icon: <FileText className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => openNote(note.id),
        },
        {
          id: 'copy-title',
          label: l('复制标题', 'Copy title'),
          icon: <Copy className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => copyTextToClipboard(noteDisplayTitle(note.title, l)),
        },
        {
          id: 'copy-content',
          label: l('复制正文', 'Copy body'),
          disabled: !contentText.trim(),
          icon: <Copy className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => copyTextToClipboard(contentText),
        },
        { type: 'separator', id: 'note-folder-separator' },
        ...folderMoveEntries,
        { type: 'separator', id: 'note-state-separator' },
        {
          id: 'toggle-pin',
          label: note.isPinned ? l('取消置顶', 'Unpin note') : l('置顶笔记', 'Pin note'),
          icon: <Pin className="h-4 w-4" fill={note.isPinned ? 'currentColor' : 'none'} strokeWidth={1.8} />,
          onSelect: () => {
            void updateWorkspaceNote(note.id, { isPinned: !note.isPinned })
              .catch((error) => toast.error(noteErrorMessage(error, l)));
          },
        },
        {
          id: 'toggle-favorite',
          label: note.isFavorite ? l('取消收藏', 'Remove favorite') : l('收藏笔记', 'Favorite note'),
          icon: <Star className="h-4 w-4" fill={note.isFavorite ? 'currentColor' : 'none'} strokeWidth={1.8} />,
          onSelect: () => {
            void updateWorkspaceNote(note.id, { isFavorite: !note.isFavorite })
              .catch((error) => toast.error(noteErrorMessage(error, l)));
          },
        },
        { type: 'separator', id: 'note-danger-separator' },
        {
          id: 'delete-note',
          label: l('删除笔记', 'Delete note'),
          tone: 'danger',
          icon: <Trash2 className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => {
            void confirmAndDeleteNote(note).catch((error) => toast.error(noteErrorMessage(error, l)));
          },
        },
      ];
    }

    if (contextMenu.kind === 'folder') {
      const { folder } = contextMenu;

      return [
        {
          id: 'new-note-in-folder',
          label: l('在此分类新建笔记', 'New note in this category'),
          tone: 'accent',
          icon: <Plus className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => handleCreateNote(folder.id),
        },
        {
          id: 'new-child-folder',
          label: l('新建子分类', 'New subcategory'),
          icon: <FolderPlus className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => startCreateFolder(folder.id),
        },
        {
          id: 'rename-folder',
          label: l('重命名分类', 'Rename category'),
          icon: <Pencil className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => startRenameFolder(folder),
        },
        { type: 'separator', id: 'folder-danger-separator' },
        {
          id: 'delete-folder',
          label: l('删除分类', 'Delete category'),
          tone: 'danger',
          icon: <Trash2 className="h-4 w-4" strokeWidth={1.8} />,
          onSelect: () => deleteFolder(folder),
        },
      ];
    }

    return [
      {
        id: 'new-note',
        label: l('新建笔记', 'New note'),
        tone: 'accent',
        icon: <Plus className="h-4 w-4" strokeWidth={1.8} />,
        onSelect: handleCreateNoteInCurrentFolder,
      },
      {
        id: 'new-folder',
        label: l('新建一级分类', 'New top-level category'),
        tone: 'accent',
        icon: <FolderPlus className="h-4 w-4" strokeWidth={1.8} />,
        onSelect: () => startCreateFolder(null),
      },
      {
        id: 'clear-filter',
        label: l('清除筛选', 'Clear filters'),
        disabled: !search && !tag && !pageKind && !activeFolderId,
        icon: <Search className="h-4 w-4" strokeWidth={1.8} />,
        onSelect: () => {
          setSearch('');
          setPageKind(null);
          setTag(null);
          setActiveFolderId(null);
        },
      },
    ];
  }, [
    activeFolderId,
    confirmAndDeleteNote,
    contextMenu,
    deleteFolder,
    folders,
    l,
    handleCreateNote,
    handleCreateNoteInCurrentFolder,
    openNote,
    pageKind,
    setPageKind,
    search,
    setSearch,
    setTag,
    startCreateFolder,
    startRenameFolder,
    tag,
    updateWorkspaceNote,
  ]);

  const rightPanel = (
    <NotesRightPanel
      note={activeNote}
      papers={papers}
      onOpenNote={openNote}
      onOpenPaper={handleOpenPaper}
      onSelectHeading={handleSelectOutlineHeading}
      onClose={closeRightPanel}
    />
  );

  return (
    <div
      ref={workspaceRef}
      data-narrow={narrow}
      className="relative pq-notes-workspace pq-workspace-surface grid h-full min-h-0 overflow-hidden text-[var(--pq-text)]"
      style={{
        gridTemplateColumns: narrow ? '236px minmax(0, 1fr)' : rightPanelOpen
          ? '300px minmax(420px, 1fr) 320px'
          : '300px minmax(420px, 1fr)',
      }}
    >
      <aside
        className="flex h-full min-h-0 flex-col overflow-hidden border-r border-[var(--pq-border-subtle)] bg-[var(--pq-surface-1)]"
        onContextMenu={openSurfaceContextMenu}
      >
        <div className="border-b border-[var(--pq-border-subtle)] px-3 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--pq-bg-secondary)] text-[var(--pq-text-muted)]">
                <NotebookText className="h-4 w-4" strokeWidth={1.8} />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-[var(--pq-text)]">{l('笔记', 'Notes')}</div>
                <div className="mt-0.5 text-xs text-[var(--pq-text-faint)]">
                  {l(`${notes.length} 条笔记`, `${notes.length} notes`)}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleIndexRebuild()}
                disabled={indexRebuilding}
                className="pq-icon-button flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--pq-bg-secondary)] text-[var(--pq-text-muted)] hover:text-[var(--pq-accent)] disabled:opacity-50"
                title={l('重建笔记语义索引', 'Rebuild note semantic index')}
                aria-label={l('重建笔记语义索引', 'Rebuild note semantic index')}
              >
                <RefreshCw className={cn('h-4 w-4', indexRebuilding && 'animate-spin')} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                onClick={() => void handleVaultSync()}
                disabled={vaultSyncing}
                className="pq-icon-button flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--pq-bg-secondary)] text-[var(--pq-text-muted)] transition hover:text-[var(--pq-accent)] disabled:opacity-50"
                title={l('同步笔记 vault（兼容 Obsidian）', 'Sync notes vault (Obsidian compatible)')}
                aria-label={l('同步笔记 vault（兼容 Obsidian）', 'Sync notes vault (Obsidian compatible)')}
              >
                <FolderSync className="h-4 w-4" strokeWidth={1.8} />
              </button>
              <button
                type="button"
                onClick={handleCreateNoteInCurrentFolder}
                className="pq-icon-button flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]"
                title={l('新建笔记', 'New note')}
                aria-label={l('新建笔记', 'New note')}
              >
                <Plus className="h-4 w-4" strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <label className="pq-input mt-3 flex h-8 items-center gap-2 rounded-lg px-2.5">
            <Search className="h-3.5 w-3.5 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={l('搜索', 'Search')}
              aria-label={l('搜索笔记', 'Search notes')}
              className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[var(--pq-text-faint)]"
            />
            {search ? (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="shrink-0 text-[var(--pq-text-faint)] hover:text-[var(--pq-text)]"
                title={l('清除搜索', 'Clear search')}
                aria-label={l('清除搜索', 'Clear search')}
              >
                <X className="h-3 w-3" strokeWidth={1.8} />
              </button>
            ) : null}
          </label>

          <div className="mt-2 flex items-center gap-2">
            <PageKindSelect filter value={pageKind} change={setPageKind} />
            <Button size="sm" aria-pressed={flat} onClick={() => setFlat(!flat)}>
              {flat ? l('目录', 'Folders') : l('平铺', 'Flat list')}
            </Button>
          </div>
          {tags.length > 0 && <div className="mt-2 flex max-h-20 flex-wrap gap-1 overflow-auto">
            {tags.map((item) => (
              <button key={item.tag} type="button" className="pq-chip max-w-full truncate text-xs"
                aria-pressed={tag === item.tag} onClick={() => setTag(tag === item.tag ? null : item.tag)}>
                #{item.tag} · {item.count}
              </button>
            ))}
          </div>}
          {tag ? (
            <div className="mt-2 flex items-center gap-1.5" data-testid="active-tag-filter">
              <button
                type="button"
                onClick={() => setTag(null)}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-2 py-0.5 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-active)]"
                title={l(`清除标签筛选 #${tag}`, `Clear tag filter #${tag}`)}
                aria-label={l(`清除标签筛选 #${tag}`, `Clear tag filter #${tag}`)}
              >
                <span className="truncate">#{tag}</span>
                <X className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {error ? (
            <div className="mt-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-error-bg)] bg-[var(--pq-error-bg)] px-2.5 py-1.5 text-xs text-[var(--pq-error)]">
              {noteErrorMessage(error, l)}
            </div>
          ) : null}

          {vaultMessage ? (
            <div className="mt-3 flex items-start gap-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-bg-secondary)] px-2.5 py-1.5 text-xs text-[var(--pq-text-muted)]">
              <span className="min-w-0 flex-1">{vaultMessage}</span>
              <button
                type="button"
                onClick={() => setVaultMessage(null)}
                className="shrink-0 text-[var(--pq-text-faint)] hover:text-[var(--pq-text)]"
                aria-label={l('关闭', 'Dismiss')}
              >
                <X className="h-3 w-3" strokeWidth={1.8} />
              </button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
          {loading ? (
            <div className="space-y-1">
              <div className="h-7 animate-pulse rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)]" />
              <div className="h-7 animate-pulse rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)]" />
              <div className="h-7 animate-pulse rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)]" />
            </div>
          ) : filterActive || flat ? (
            <div className="space-y-2" data-testid="filtered-notes-list">
              <div className="flex items-center justify-between gap-2 px-2">
                <span className="text-[11px] font-medium uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
                  {filterActive ? l(`匹配结果 (${notes.length})`, `Matches (${notes.length})`) : l('全部笔记', 'All notes')}
                </span>
                {filterActive && <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setPageKind(null);
                    setTag(null);
                  }}
                  className="text-[11px] text-[var(--pq-accent)] transition hover:underline"
                >
                  {l('清除筛选', 'Clear filters')}
                </button>}
              </div>
              {notes.length > 0 ? (
                <div className="space-y-0.5">
                  {notes.map((note) => {
                    const folderLabel = note.folderId ? folderPathById.get(note.folderId) : null;
                    const active = note.id === activeNote?.id;
                    const dragging = draggingNoteId === note.id;
                    return (
                      <article
                        key={note.id}
                        draggable
                        data-dragging={dragging ? 'true' : 'false'}
                        className={cn('group relative py-0.5 transition-opacity', dragging ? 'opacity-45' : '')}
                        onDragStart={(event) => handleNoteDragStart(event, note)}
                        onDragEnd={handleNoteDragEnd}
                        onContextMenu={(event) => openNoteContextMenu(event, note)}
                      >
                        <button
                          type="button"
                          onClick={() => openNote(note.id)}
                          className={cn(
                            'relative flex w-full min-w-0 flex-col gap-0.5 rounded-[var(--pq-radius-sm)] px-2 py-1.5 text-left text-xs transition',
                            active
                              ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                              : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                          )}
                        >
                          {active ? <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-[var(--pq-accent)]" /> : null}
                          <span className="flex min-w-0 items-center gap-2">
                            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
                            <span className="truncate font-medium">
                              {noteDisplayTitle(note.title, l)}
                            </span>
                            {search.trim() && channels?.[note.id] && (
                              <span className="pq-chip shrink-0 text-[11px]">
                                {noteRecallLabel(channels[note.id], l)}
                              </span>
                            )}
                          </span>
                          {folderLabel ? (
                            <span className="truncate pl-5 text-[11px] text-[var(--pq-text-faint)]">
                              {folderLabel}
                            </span>
                          ) : null}
                        </button>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <NotesEmptyState variant="list" />
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <section className="space-y-1">
                <div className="px-2 text-[11px] font-medium uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
                  {l('工作区', 'Workspace')}
                </div>

                <button
                  type="button"
                  onClick={() => selectFolder(null)}
                  className={cn(
                    'flex h-8 w-full items-center justify-between rounded-lg px-2 text-xs transition',
                    !tag && !activeFolderId
                      ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                      : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                    <span className="truncate">{l('全部笔记', 'All notes')}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--pq-text-faint)]">{notes.length}</span>
                </button>

                <div>
                  <div className="group flex items-center gap-1">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (uncategorizedCount > 0) toggleFolder(UNCATEGORIZED_FOLDER_ID);
                      }}
                      className={cn(
                        'flex h-7 w-5 shrink-0 items-center justify-center rounded-md text-[var(--pq-text-faint)] transition',
                        uncategorizedCount > 0 ? 'hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]' : 'opacity-0',
                      )}
                      aria-label={uncategorizedExpanded ? l('折叠未分类', 'Collapse uncategorized') : l('展开未分类', 'Expand uncategorized')}
                      disabled={uncategorizedCount === 0}
                    >
                      {uncategorizedExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.8} />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.8} />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => selectFolder(UNCATEGORIZED_FOLDER_ID)}
                      onDoubleClick={() => {
                        if (uncategorizedCount > 0) toggleFolder(UNCATEGORIZED_FOLDER_ID);
                      }}
                      onDragOver={handleUncategorizedDragOver}
                      onDragLeave={handleUncategorizedDragLeave}
                      onDrop={handleUncategorizedDrop}
                      className={cn(
                        'flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-transparent px-2 text-xs transition',
                        dragOverFolderId === UNCATEGORIZED_FOLDER_ID
                          ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                          : '',
                        activeFolderId === UNCATEGORIZED_FOLDER_ID
                          ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-text)]'
                          : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                      )}
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        {uncategorizedExpanded ? (
                          <FolderOpen className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                        ) : (
                          <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                        )}
                        <span className="truncate">{l('未分类', 'Uncategorized')}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-[var(--pq-text-faint)]">{uncategorizedCount}</span>
                    </button>
                  </div>

                  {uncategorizedExpanded ? (
                    <div className="mt-0.5 space-y-0.5">
                      {(notesByFolder.get(null) ?? []).map((note) => (
                        <FolderNoteTreeItem
                          key={note.id}
                          note={note}
                          depth={1}
                          active={note.id === activeNote?.id}
                          dragging={draggingNoteId === note.id}
                          onSelect={openNote}
                          onDragStart={handleNoteDragStart}
                          onDragEnd={handleNoteDragEnd}
                          onContextMenu={openNoteContextMenu}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="space-y-1">
                <div className="flex h-7 items-center justify-between px-2">
                  <span className="text-[11px] font-medium uppercase tracking-[0.08em] text-[var(--pq-text-faint)]">
                    {l('分类', 'Folders')}
                  </span>
                  <button
                    type="button"
                    onClick={() => startCreateFolder(null)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--pq-text-faint)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                    title={l('新建一级分类', 'New top-level category')}
                    aria-label={l('新建一级分类', 'New top-level category')}
                  >
                    <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                </div>

                {creatingRootFolder ? (
                  <FolderInlineEditor
                    depth={0}
                    value={folderEditDraft.value}
                    placeholder={l('分类名称', 'Category name')}
                    mode="create"
                    onChange={updateFolderEditValue}
                    onCommit={commitFolderEdit}
                    onCancel={cancelFolderEdit}
                  />
                ) : null}

                {(childrenByParent.get(null) ?? []).map((folder) => (
                  <FolderTreeItem
                    key={folder.id}
                    folder={folder}
                    depth={0}
                    childrenByParent={childrenByParent}
                    notesByFolder={notesByFolder}
                    activeFolderId={activeFolderId}
                    activeNoteId={activeNote?.id ?? null}
                    expandedFolderIds={expandedFolderIds}
                    noteCounts={folderNoteCounts}
                    draggingNoteId={draggingNoteId}
                    dragOverFolderId={dragOverFolderId}
                    folderEditDraft={folderEditDraft}
                    onSelect={selectFolder}
                    onToggle={toggleFolder}
                    onNoteSelect={openNote}
                    onNoteDragStart={handleNoteDragStart}
                    onNoteDragEnd={handleNoteDragEnd}
                    onNoteContextMenu={openNoteContextMenu}
                    onFolderDragOver={handleFolderDragOver}
                    onFolderDragLeave={handleFolderDragLeave}
                    onFolderDrop={handleFolderDrop}
                    onFolderEditChange={updateFolderEditValue}
                    onFolderEditCommit={commitFolderEdit}
                    onFolderEditCancel={cancelFolderEdit}
                    onContextMenu={openFolderContextMenu}
                  />
                ))}

                {!creatingRootFolder && (childrenByParent.get(null) ?? []).length === 0 ? (
                  <button
                    type="button"
                    onClick={() => startCreateFolder(null)}
                    className="flex h-9 w-full items-center gap-2 rounded-lg border border-dashed border-[var(--pq-border)] px-2 text-left text-xs text-[var(--pq-text-faint)] transition hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text-muted)]"
                  >
                    <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span className="truncate">{l('新建分类', 'New category')}</span>
                  </button>
                ) : null}
              </section>

              {notes.length === 0 ? <NotesEmptyState variant="list" /> : null}
            </div>
          )}
        </div>
        <TrashDrawer generation={trashGeneration} restored={(item) => {
          setPinnedActiveNote(item);
          setActiveNoteId(item.id);
          openNoteTab(item.id, noteDisplayTitle(item.title, l));
          setMainView('editor');
        }} />
      </aside>
      {conflicts && <VaultConflictDrawer stats={conflicts} close={() => setConflicts(null)}
        retry={() => { setConflicts(null); void handleVaultSync(); }} />}

      <div className="relative flex h-full min-w-0 flex-col overflow-hidden bg-[var(--pq-bg-primary)] p-3">
        {/* 入口放进文档流而非浮层：原先 absolute 定位会直接盖住笔记标题首行。 */}
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setMainView((current) => (current === 'editor' ? 'graph' : 'editor'))}
            className="pq-icon-button flex h-8 items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 text-xs text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-soft)] transition hover:text-[var(--pq-accent)]"
            title={mainView === 'editor' ? l('查看笔记图谱与体检', 'View notes graph and health check') : l('返回编辑器', 'Back to editor')}
            aria-label={mainView === 'editor' ? l('查看笔记图谱与体检', 'View notes graph and health check') : l('返回编辑器', 'Back to editor')}
          >
            <Network className="h-3.5 w-3.5" strokeWidth={1.8} />
            {mainView === 'editor' ? l('图谱', 'Graph') : l('编辑', 'Edit')}
          </button>
          <NoteExportDialog paths={folderPathById} note={activeNote} folders={folders} folderId={activeFolderId} />
        </div>
        {mainView === 'graph' ? (
          <div className="min-h-0 flex-1">
            <NotesGraphView
              notes={notes}
              folders={folders}
              onOpenNote={(noteId) => {
                openNote(noteId);
                setMainView('editor');
              }}
            />
          </div>
        ) : null}
        {!rightPanelOpen && mainView === 'editor' ? (
          <button
            type="button"
            ref={outlineTrigger}
            onClick={() => setRightPanelOpen(true)}
            className="pq-icon-button absolute right-3 top-1/2 z-20 h-9 w-7 -translate-y-1/2 rounded-r-none border border-r-0 border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]"
            title={l('显示大纲', 'Show outline')}
            aria-label={l('显示大纲', 'Show outline')}
          >
            <PanelRightOpen className="h-4 w-4" strokeWidth={1.8} />
          </button>
        ) : null}

        <div
          className={cn(
            'min-h-0 flex-1 flex-col overflow-hidden',
            mainView === 'editor' ? 'flex' : 'hidden',
          )}
          hidden={mainView !== 'editor'}
        >
          {activeNote ? (
            <NoteEditor
              key={activeNote.id}
              note={activeNote}
              workspaceActive={workspaceActive}
              active={mainView === 'editor'}
              saving={saving}
              notes={editorNotes}
              filtered={filterActive}
              onExternalUpdateApply={(item) => {
                setPinnedActiveNote(item);
                updateNoteTabTitle(item.id, noteDisplayTitle(item.title, l));
                void loadNotes();
              }}
              tags={tags}
              papers={papers}
              onUpdate={async (noteId, patch, options) => {
                const updated = await updateWorkspaceNote(noteId, patch, {
                  ...options,
                  sourceId: options?.sourceId ?? NOTES_WORKSPACE_EDITOR_SOURCE_ID,
                });
                setPinnedActiveNote((current) => current?.id === updated.id ? updated : current);
                updateNoteTabTitle(updated.id, noteDisplayTitle(updated.title, l));
                setNoteTabExternalUpdate(updated.id, false);
                return updated;
              }}
              editorSourceId={NOTES_WORKSPACE_EDITOR_SOURCE_ID}
              pendingHeadingJump={pendingHeadingJump?.noteId === activeNote.id ? pendingHeadingJump : null}
              onExternalUpdateChange={setNoteTabExternalUpdate}
              onOpenNote={openNote}
              onTagClick={setTag}
              onPaperClick={handleOpenPaper}
              onJumpToNoteAnchor={handleJumpToNoteAnchor}
            />
          ) : (
            <NotesEmptyState variant="editor" />
          )}
        </div>
      </div>

      {rightPanelOpen && (narrow ? (
        <Dialog open onClose={closeRightPanel} labelledBy="notes-outline-title"
          className="!absolute inset-y-0 right-0 !w-[min(320px,100%)] !rounded-none">
          <span id="notes-outline-title" className="sr-only">{l('大纲与反向链接', 'Outline and backlinks')}</span>
          {rightPanel}
        </Dialog>
      ) : rightPanel)}

      {contextMenu ? (
        <NotesContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          title={contextMenu.kind === 'note' ? noteDisplayTitle(contextMenu.note.title, l) : l('笔记', 'Notes')}
          entries={contextMenuEntries}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </div>
  );
}

export default NotesWorkspace;
