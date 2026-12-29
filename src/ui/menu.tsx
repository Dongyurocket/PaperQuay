import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { cn } from '../utils/cn';

/**
 * 统一右键菜单原语。
 *
 * 背景：`components/ContextMenu.tsx` 与 `features/notes/NotesContextMenu.tsx` 曾是两份
 * 逐行相同的实现（props、类型结构、分隔符、高度估算与贴边钳制逻辑完全一致），笔记侧
 * 只是多出了两个文本选择辅助函数。这里合并为唯一实现，两个旧模块改为薄 re-export，
 * 7 个调用点的 import 路径与用法保持不变。
 *
 * 行为约束（与合并前逐条一致，重构时勿改）：
 *   - 点击遮罩、或在遮罩上再次右键，关闭菜单；
 *   - `tone="danger"` 用错误色，`tone="accent"` 用强调色，默认项为弱化文字；
 *   - 超出窗口右下边缘时，按宽度与估算高度钳制回窗口内并留 8px 安全边距；
 *   - 传入 keyboardAnchor 时打开即聚焦首项；无论以何种方式打开，
 *     Esc/方向键/Home/End 都可用，关闭时把焦点归还给触发元素（E4）。
 */

export interface MenuItem {
  id: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  disabled?: boolean;
  checked?: boolean;
  tone?: 'default' | 'accent' | 'danger';
  onSelect: () => void | Promise<void>;
}

export type MenuEntry = MenuItem | { type: 'separator'; id: string };

interface MenuProps {
  x: number;
  y: number;
  title?: string;
  entries: MenuEntry[];
  onClose: () => void;
  width?: number;
  keyboardAnchor?: HTMLButtonElement;
}

function isSeparator(entry: MenuEntry): entry is { type: 'separator'; id: string } {
  return 'type' in entry && entry.type === 'separator';
}

function estimateMenuHeight(entries: MenuEntry[], hasTitle: boolean) {
  let height = (hasTitle ? 42 : 8) + 10;
  for (const entry of entries) {
    if (isSeparator(entry)) {
      height += 9;
    } else {
      height += entry.hint ? 50 : 34;
    }
  }
  return height;
}

function clampPosition(x: number, y: number, width: number, height: number) {
  if (typeof window === 'undefined') return { left: x, top: y };

  return {
    left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(y, window.innerHeight - Math.min(height, 420, window.innerHeight - 32) - 8)),
  };
}

export function Menu({
  x,
  y,
  title,
  entries,
  onClose,
  width = 224,
  keyboardAnchor,
}: MenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const restoreFocus = useCallback(() => {
    const target = keyboardAnchor ?? restoreFocusRef.current;
    target?.focus?.();
  }, [keyboardAnchor]);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    if (keyboardAnchor) (first ?? menuRef.current)?.focus();

    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        restoreFocus();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        onCloseRef.current();
        restoreFocus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (index + 1) % items.length
          : (index <= 0 ? items.length - 1 : index - 1);
      items[next].focus();
    };
    document.addEventListener('keydown', handleDocumentKeyDown, true);
    return () => document.removeEventListener('keydown', handleDocumentKeyDown, true);
  }, [keyboardAnchor, restoreFocus]);

  const position = clampPosition(x, y, width, estimateMenuHeight(entries, Boolean(title)));

  const menu = (
    <div
      className="fixed inset-0 z-[10000]"
      onClick={onClose}
      onContextMenu={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div
        ref={menuRef}
        role="menu"
        aria-label={keyboardAnchor?.getAttribute("aria-label") ?? keyboardAnchor?.title ?? title}
        tabIndex={-1}
        className={cn("pq-card fixed flex max-h-[min(420px,calc(100vh-32px))] flex-col overflow-hidden p-1 shadow-[var(--pq-shadow-dialog)]", keyboardAnchor && "!rounded-[var(--pq-radius-sm)]")}
        style={{ left: position.left, top: position.top, width, boxShadow: keyboardAnchor ? "var(--pq-shadow-dialog)" : undefined }}
        onClick={(event) => event.stopPropagation()}
      >
        {title ? (
          <div className="border-b border-[var(--pq-border-subtle)] px-2.5 py-2 text-xs font-medium text-[var(--pq-text-muted)]">
            <div className="truncate">{title}</div>
          </div>
        ) : null}

        <div className="min-h-0 overflow-y-auto py-1">
          {entries.map((entry) => {
            if (isSeparator(entry)) {
              return <div key={entry.id} className="my-1 border-t border-[var(--pq-border-subtle)]" />;
            }

            return (
              <button
                key={entry.id}
                type="button"
                disabled={entry.disabled}
                role={entry.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={entry.checked === undefined ? undefined : entry.checked}
                tabIndex={-1}
                onClick={() => {
                  if (entry.disabled) return;
                  onClose();
                  restoreFocus();
                  void entry.onSelect();
                }}
                className={cn(
                  'flex gap-2 rounded-[var(--pq-radius-sm)] px-2.5 text-left text-xs font-medium transition disabled:opacity-45',
                  entry.hint ? 'min-h-8 w-full items-start py-1.5' : 'h-8 w-full items-center',
                  keyboardAnchor && '!rounded-[var(--pq-radius-sm)]',
                  entry.tone === 'danger'
                    ? 'text-[var(--pq-error)] hover:bg-[var(--pq-error-bg)]'
                    : entry.tone === 'accent'
                      ? 'text-[var(--pq-accent)] hover:bg-[var(--pq-accent-bg)]'
                      : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                )}
              >
                {entry.checked && !entry.icon ? <Check aria-hidden="true" className="h-4 w-4 shrink-0" /> : null}
                {entry.icon ? (
                  <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center', entry.hint && 'mt-0.5')}>
                    {entry.icon}
                  </span>
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{entry.label}</span>
                  {entry.hint ? (
                    <span className="mt-0.5 block text-[11px] font-normal leading-4 text-[var(--pq-text-muted)]">
                      {entry.hint}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? menu : createPortal(menu, document.body);
}
