import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
import { pickDocumentLocaleText } from '../../../i18n/uiLanguage';
import { DIALOG_OPEN_EVENT } from '../../../ui/dialog';

/** Strictly below shared Dialog overlay (`z-[120]`) so popups never float over modals. */
export const SUGGESTION_MENU_Z_INDEX = 90;

export interface NoteSuggestionItem {
  id: string;
  label: string;
  description?: string;
  /** UI 数据项（如模板命令）的英文展示文案；普通数据（笔记标题/标签）留空。 */
  labelEn?: string;
  descriptionEn?: string;
  /** slash 基础命令以英文为 label，中文展示走 labelZh/descriptionZh。 */
  labelZh?: string;
  descriptionZh?: string;
}

function getEditorDom(props: SuggestionProps<NoteSuggestionItem> | null): HTMLElement | null {
  try {
    const dom = props?.editor?.view?.dom;
    return dom instanceof HTMLElement ? dom : null;
  } catch {
    return null;
  }
}

function hasBlockingModalDialog(editorDom: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  for (const dialog of dialogs) {
    if (!editorDom || !dialog.contains(editorDom)) {
      return true;
    }
  }
  return false;
}

function isEditorHiddenOrDetached(editorDom: HTMLElement | null): boolean {
  if (!editorDom) return false;
  if (!editorDom.isConnected) return true;
  if (editorDom.closest('[hidden], [aria-hidden="true"]')) return true;
  let current: HTMLElement | null = editorDom;
  while (current && current !== document.body && current !== document.documentElement) {
    if (
      current.style.display === 'none' ||
      current.style.visibility === 'hidden' ||
      current.classList.contains('hidden')
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function exitActiveSuggestionPlugins(props: SuggestionProps<NoteSuggestionItem> | null): void {
  const editor = props?.editor;
  if (!editor || editor.isDestroyed) return;
  try {
    const view = editor.view;
    if (!view || !view.state) return;
    const activeKeys: unknown[] = [];
    for (const plugin of view.state.plugins) {
      const pluginState = plugin.getState(view.state) as
        | { active?: boolean; range?: unknown; decorationId?: unknown }
        | undefined;
      if (pluginState?.active && pluginState.range && 'decorationId' in pluginState) {
        const key = (plugin as { spec?: { key?: unknown } }).spec?.key;
        if (key) activeKeys.push(key);
      }
    }
    if (activeKeys.length === 0) return;
    let tr = view.state.tr;
    for (const key of activeKeys) {
      tr = tr.setMeta(key as Parameters<typeof tr.setMeta>[0], { exit: true });
    }
    view.dispatch(tr);
  } catch {
    // Ignore view teardown or minimal mock editors in unit tests.
  }
}

function placePopup(popup: HTMLDivElement, props: SuggestionProps<NoteSuggestionItem>) {
  let rect: DOMRect | null = null;
  try {
    rect = props.clientRect?.() ?? null;
  } catch {
    rect = null;
  }

  if (!rect) {
    try {
      const coords = props.editor.view.coordsAtPos(props.range.to);
      rect = new DOMRect(coords.left, coords.top, coords.right - coords.left, coords.bottom - coords.top);
    } catch {
      rect = null;
    }
  }
  if (!rect) {
    const editorRect = props.editor.view.dom.getBoundingClientRect();
    rect = new DOMRect(editorRect.left + 24, editorRect.top + 24, 0, 20);
  }

  const width = Math.min(260, Math.max(180, window.innerWidth - 24));
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.left));
  const maxTop = Math.max(12, window.innerHeight - 220);
  const top = Math.min(rect.bottom + 8, maxTop);

  popup.style.left = `${left}px`;
  popup.style.top = `${Math.max(12, top)}px`;
  popup.style.width = `${width}px`;
}

function renderItems(
  popup: HTMLDivElement,
  props: SuggestionProps<NoteSuggestionItem>,
  selectedIndex: number,
) {
  popup.replaceChildren();

  if (props.items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pq-tiptap-suggestion-empty';
    empty.textContent = pickDocumentLocaleText('没有匹配项', 'No matches');
    empty.style.color = 'var(--pq-text-muted)';
    empty.style.minHeight = '34px';
    popup.appendChild(empty);
    return;
  }

  props.items.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = [
      'pq-tiptap-suggestion-item',
      index === selectedIndex ? 'is-selected' : '',
    ].filter(Boolean).join(' ');

    button.style.display = 'flex';
    button.style.width = '100%';
    button.style.minHeight = '34px';
    button.style.flexDirection = 'column';
    button.style.alignItems = 'stretch';
    button.style.justifyContent = 'center';
    button.style.gap = '2px';
    button.style.border = '0';
    button.style.background = index === selectedIndex ? 'var(--pq-accent-bg)' : 'transparent';
    button.style.color = 'var(--pq-text-primary)';
    button.style.textAlign = 'left';

    const label = document.createElement('span');
    label.className = 'pq-tiptap-suggestion-label';
    // 模板项：label 中文 + labelEn 英文；slash 基础项：label 英文 + labelZh 中文；
    // 笔记标题、标签等数据项不带双语字段，保持原文。
    const zhLabel = item.labelZh ?? item.label;
    const enLabel = item.labelEn ?? (item.labelZh ? item.label : null);
    label.textContent = (enLabel
      ? pickDocumentLocaleText(zhLabel, enLabel)
      : item.label) || item.id;
    label.style.display = 'block';
    label.style.color = 'var(--pq-text-primary)';
    label.style.fontSize = '13px';
    label.style.fontWeight = '650';
    label.style.lineHeight = '18px';
    button.appendChild(label);

    if (item.description) {
      const description = document.createElement('span');
      description.className = 'pq-tiptap-suggestion-description';
      const zhDescription = item.descriptionZh ?? item.description;
      const enDescription = item.descriptionEn
        ?? (item.descriptionZh ? item.description : null);
      description.textContent = enDescription
        ? pickDocumentLocaleText(zhDescription, enDescription)
        : item.description;
      description.style.display = 'block';
      description.style.color = 'var(--pq-text-faint)';
      description.style.fontSize = '11px';
      description.style.lineHeight = '15px';
      button.appendChild(description);
    }

    button.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      props.command(item);
    });
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    popup.appendChild(button);
  });
}

export function createSuggestionMenu() {
  let popup: HTMLDivElement | null = null;
  let latestProps: SuggestionProps<NoteSuggestionItem> | null = null;
  let selectedIndex = 0;
  let cleanupListeners: (() => void) | null = null;
  let dismissing = false;

  const cleanupPopup = () => {
    cleanupListeners?.();
    cleanupListeners = null;
    popup?.remove();
    popup = null;
    latestProps = null;
    selectedIndex = 0;
  };

  const dismiss = () => {
    if (dismissing) return;
    dismissing = true;
    const propsToExit = latestProps;
    try {
      cleanupPopup();
      exitActiveSuggestionPlugins(propsToExit);
    } finally {
      dismissing = false;
    }
  };

  const attachDismissListeners = (props: SuggestionProps<NoteSuggestionItem>) => {
    cleanupListeners?.();
    cleanupListeners = null;

    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const editor = props.editor;
    const editorDom = getEditorDom(props);

    const handleEditorBlur = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget;
      if (
        nextTarget instanceof Node &&
        (popup?.contains(nextTarget) || editorDom?.contains(nextTarget))
      ) {
        return;
      }
      dismiss();
    };

    const handleTiptapBlur = ({ event }: { event?: FocusEvent } = {}) => {
      const nextTarget = event?.relatedTarget;
      if (
        nextTarget instanceof Node &&
        (popup?.contains(nextTarget) || editorDom?.contains(nextTarget))
      ) {
        return;
      }
      dismiss();
    };

    const handleWindowBlur = () => {
      dismiss();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        dismiss();
      }
    };

    const handleDocumentPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (popup?.contains(target) || editorDom?.contains(target))
      ) {
        return;
      }
      dismiss();
    };

    const handleDocumentFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (popup?.contains(target) || editorDom?.contains(target))
      ) {
        return;
      }
      dismiss();
    };

    const handleDialogOpen = () => {
      dismiss();
    };

    window.addEventListener(DIALOG_OPEN_EVENT, handleDialogOpen);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('pointerdown', handleDocumentPointerDown, true);
    document.addEventListener('focusin', handleDocumentFocusIn, true);
    editorDom?.addEventListener('blur', handleEditorBlur);
    editorDom?.addEventListener('focusout', handleEditorBlur);
    editor?.on?.('blur', handleTiptapBlur);
    editor?.on?.('destroy', dismiss);

    // Watch ancestor workspace / tab panels (e.g. App.tsx sets `hidden` or changes
    // `aria-labelledby` on `#pq-workspace-panel-notes` during workspace/tab switches)
    // and modal dialogs mounted into `document.body`.
    let ancestorObserver: MutationObserver | null = null;
    let bodyDialogObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      if (editorDom) {
        ancestorObserver = new MutationObserver((records) => {
          if (isEditorHiddenOrDetached(editorDom)) {
            dismiss();
            return;
          }
          for (const record of records) {
            if (
              record.attributeName === 'aria-labelledby' &&
              record.target instanceof Element &&
              record.target.getAttribute('role') === 'tabpanel'
            ) {
              dismiss();
              return;
            }
          }
        });

        let current: HTMLElement | null = editorDom;
        while (current && current !== document.body && current !== document.documentElement) {
          ancestorObserver.observe(current, {
            attributes: true,
            attributeFilter: ['hidden', 'aria-hidden', 'aria-labelledby', 'style', 'class'],
          });
          current = current.parentElement;
        }
      }

      if (document.body) {
        bodyDialogObserver = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (!(node instanceof Element)) continue;
              const modal = node.matches('[role="dialog"][aria-modal="true"]')
                ? node
                : node.querySelector('[role="dialog"][aria-modal="true"]');
              if (modal && (!editorDom || !modal.contains(editorDom))) {
                dismiss();
                return;
              }
            }
          }
        });
        bodyDialogObserver.observe(document.body, { childList: true });
      }
    }

    cleanupListeners = () => {
      window.removeEventListener(DIALOG_OPEN_EVENT, handleDialogOpen);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('pointerdown', handleDocumentPointerDown, true);
      document.removeEventListener('focusin', handleDocumentFocusIn, true);
      editorDom?.removeEventListener('blur', handleEditorBlur);
      editorDom?.removeEventListener('focusout', handleEditorBlur);
      editor?.off?.('blur', handleTiptapBlur);
      editor?.off?.('destroy', dismiss);
      ancestorObserver?.disconnect();
      bodyDialogObserver?.disconnect();
    };
  };

  const update = (props: SuggestionProps<NoteSuggestionItem>) => {
    if (!popup) return;
    const editorDom = getEditorDom(props);
    if (hasBlockingModalDialog(editorDom) || isEditorHiddenOrDetached(editorDom)) {
      dismiss();
      return;
    }
    latestProps = props;
    selectedIndex = Math.min(selectedIndex, Math.max(0, props.items.length - 1));
    renderItems(popup, props, selectedIndex);
    placePopup(popup, props);
  };

  const choose = () => {
    const item = latestProps?.items[selectedIndex];
    if (!item || !latestProps) return false;
    latestProps.command(item);
    return true;
  };

  const ensurePopup = (props: SuggestionProps<NoteSuggestionItem>) => {
    const editorDom = getEditorDom(props);
    if (hasBlockingModalDialog(editorDom) || isEditorHiddenOrDetached(editorDom)) {
      cleanupPopup();
      return null;
    }
    if (popup) return popup;

    popup = document.createElement('div');
    popup.className = 'pq-tiptap-suggestion-menu';
    popup.style.position = 'fixed';
    popup.style.zIndex = String(SUGGESTION_MENU_Z_INDEX);
    popup.style.display = 'block';
    popup.style.visibility = 'visible';
    popup.style.opacity = '1';
    popup.style.pointerEvents = 'auto';
    popup.style.minWidth = '260px';
    popup.style.maxWidth = '320px';
    popup.style.maxHeight = '320px';
    popup.style.overflowY = 'auto';
    popup.style.background = 'var(--pq-surface-1)';
    popup.style.color = 'var(--pq-text-primary)';
    popup.style.border = '1px solid var(--pq-border)';
    popup.style.borderRadius = 'var(--pq-radius-md)';
    popup.style.boxShadow = 'var(--pq-shadow-dialog)';
    popup.style.padding = '6px';
    popup.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    popup.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    document.body.appendChild(popup);
    attachDismissListeners(props);

    return popup;
  };

  const move = (delta: number) => {
    if (!latestProps?.items.length) return false;
    selectedIndex = (selectedIndex + delta + latestProps.items.length) % latestProps.items.length;
    update(latestProps);
    return true;
  };

  return {
    onBeforeStart(props: SuggestionProps<NoteSuggestionItem>) {
      latestProps = props;
      const nextPopup = ensurePopup(props);
      if (!nextPopup) return;
      selectedIndex = 0;
      placePopup(nextPopup, props);
    },
    onStart(props: SuggestionProps<NoteSuggestionItem>) {
      latestProps = props;
      const nextPopup = ensurePopup(props);
      if (!nextPopup) return;
      selectedIndex = 0;
      update(props);
    },
    onBeforeUpdate(props: SuggestionProps<NoteSuggestionItem>) {
      if (!popup) return;
      placePopup(popup, props);
    },
    onUpdate(props: SuggestionProps<NoteSuggestionItem>) {
      update(props);
    },
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (!popup) return false;
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        cleanupPopup();
        return true;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        return move(1);
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        return move(-1);
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        return choose();
      }
      return false;
    },
    onExit() {
      cleanupPopup();
    },
  };
}
