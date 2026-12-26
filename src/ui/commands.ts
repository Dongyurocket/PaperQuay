import { useEffect } from 'react';
import { isImeComposing } from '../utils/ime.ts';

/**
 * 全局动作注册表与快捷键。
 *
 * 背景：此前全仓库没有任何快捷键注册表，桌面应用的键盘通道完全缺失
 * （`grep -i shortcut` 为空），每个面板各自处理 Enter/Escape。
 *
 * 设计取舍：
 *   - 动作由各 feature 通过 `registerCommands()` 注册（幂等，按 id 覆盖）；
 *   - 快捷键只声明在注册表里，统一由 `useGlobalShortcuts()` 在 App 层监听，
 *     避免各组件各自 window.addEventListener 造成重复触发与优先级混乱；
 *   - 输入框内不触发单键快捷方式，避免打断写作。
 */

export interface AppCommand {
  id: string;
  /** 面板里显示的名称，同时用于命令面板搜索。 */
  title: string;
  /** 命令面板里的分组标签，如「导航」「编辑」。 */
  group?: string;
  /** 命令面板里的补充说明。 */
  subtitle?: string;
  keywords?: string[];
  /** 例如 "mod+k"、"mod+w"；mod 在 Windows/Linux 为 Ctrl，macOS 为 Meta。 */
  shortcut?: string;
  /** Hidden workspaces can leave commands registered without taking shortcuts. */
  isAvailable?: () => boolean;
  /** 允许在输入框/可编辑区域中依然触发该组合快捷键（例如查找 mod+f）。 */
  allowInEditable?: boolean;
  run: () => void | Promise<void>;
}

const commands = new Map<string, AppCommand>();
const listeners = new Set<() => void>();
let openDialogChecker: () => boolean = () => false;

/** 由 dialog.tsx 注册模态栈检测器，避免 commands.ts 直接导入 JSX/TSX 破坏纯 Node 单测。 */
export function registerOpenDialogChecker(checker: () => boolean): void {
  openDialogChecker = checker;
}

function hasActiveModalDialog(): boolean {
  if (openDialogChecker()) {
    return true;
  }

  if (typeof document !== 'undefined') {
    return Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
  }

  return false;
}

export function registerCommands(next: AppCommand[]): () => void {
  for (const command of next) {
    commands.set(command.id, command);
  }

  for (const listener of listeners) listener();

  return () => {
    for (const command of next) {
      // 只在仍是同一条注册时移除，避免旧组件的清理覆盖后来者的同名命令。
      if (commands.get(command.id) === command) {
        commands.delete(command.id);
      }
    }

    for (const listener of listeners) listener();
  };
}

export function listCommands(): AppCommand[] {
  return Array.from(commands.values()).filter((command) => command.isAvailable?.() !== false);
}

export function subscribeCommands(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function runCommand(id: string) {
  const command = commands.get(id);

  if (!command || command.isAvailable?.() === false) return Promise.resolve();

  return Promise.resolve(command.run());
}

export function isMacPlatform() {
  // 兼容无 window 的运行环境（Node 单测），避免直接访问全局对象导致抛错。
  if (typeof window === 'undefined') return false;

  const bridgePlatform = window.paperquay?.platform;

  if (bridgePlatform) {
    return bridgePlatform === 'darwin';
  }

  return /Mac|Macintosh/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
}

export interface ParsedShortcut {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

export function parseShortcut(value: string): ParsedShortcut {
  const parts = value.toLowerCase().split('+').map((part) => part.trim()).filter(Boolean);
  const key = parts.find((part) => !['mod', 'ctrl', 'cmd', 'meta', 'shift', 'alt', 'option'].includes(part)) ?? '';

  return {
    key,
    mod: parts.some((part) => ['mod', 'ctrl', 'cmd', 'meta'].includes(part)),
    shift: parts.includes('shift'),
    alt: parts.includes('alt') || parts.includes('option'),
  };
}

/** 把 "mod+k" 渲染成当前平台的显示形式（⌘K / Ctrl+K）。 */
export function formatShortcut(value: string): string {
  const parsed = parseShortcut(value);
  const mac = isMacPlatform();
  const pieces: string[] = [];

  if (parsed.mod) pieces.push(mac ? '⌘' : 'Ctrl');
  if (parsed.shift) pieces.push(mac ? '⇧' : 'Shift');
  if (parsed.alt) pieces.push(mac ? '⌥' : 'Alt');
  pieces.push(parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key);

  return mac ? pieces.join('') : pieces.join('+');
}

function isEditableTarget(target: EventTarget | null) {
  if (!target || typeof target !== 'object') return false;

  if (typeof HTMLElement !== 'undefined' && !(target instanceof HTMLElement)) {
    return false;
  }

  const candidate = target as { isContentEditable?: boolean; tagName?: unknown };
  if (candidate.isContentEditable) return true;

  const tag = typeof candidate.tagName === 'string' ? candidate.tagName.toLowerCase() : '';

  return tag === 'input' || tag === 'textarea' || tag === 'select';
}

interface GlobalShortcutOptions {
  /** Cmd/Ctrl+K：打开或关闭命令面板（再次按下即关闭）。 */
  onCommandPalette: () => void;
}

export interface GlobalShortcutEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target: EventTarget | null;
  preventDefault: () => void;
}

/**
 * 动态分派已注册命令的全局组合快捷键。
 * 输入法合成期间或模态对话框打开时不拦截/不穿透；单键输入不拦截（必须携带 mod 或 alt 修饰键）。
 */
export function dispatchGlobalShortcutEvent(
  event: GlobalShortcutEventLike,
  options: GlobalShortcutOptions & { mac?: boolean; hasOpenDialog?: () => boolean },
): boolean {
  if (isImeComposing(event)) {
    return false;
  }

  const dialogOpen = options.hasOpenDialog ? options.hasOpenDialog() : hasActiveModalDialog();
  if (dialogOpen) {
    return false;
  }

  const mac = options.mac ?? isMacPlatform();
  const modPressed = mac ? event.metaKey : event.ctrlKey;
  const key = event.key.toLowerCase();

  // 命令面板开关：面板打开时由面板自己处理 Escape。
  if (modPressed && !event.shiftKey && !event.altKey && key === 'k') {
    event.preventDefault();
    options.onCommandPalette();
    return true;
  }

  if (!modPressed && !event.altKey) {
    return false;
  }

  const command = listCommands().find((item) => {
    if (!item.shortcut) return false;
    const parsed = parseShortcut(item.shortcut);
    return (
      parsed.key === key &&
      parsed.mod === modPressed &&
      parsed.shift === event.shiftKey &&
      parsed.alt === event.altKey
    );
  });

  if (!command) {
    return false;
  }

  const allowInEditable =
    command.allowInEditable === true ||
    (modPressed && !event.shiftKey && !event.altKey && key === 'f');

  if (!allowInEditable && isEditableTarget(event.target)) {
    return false;
  }

  event.preventDefault();
  void command.run();
  return true;
}

export function useGlobalShortcuts({ onCommandPalette }: GlobalShortcutOptions) {
  useEffect(() => {
    const mac = isMacPlatform();

    const handler = (event: KeyboardEvent) => {
      dispatchGlobalShortcutEvent(event, { onCommandPalette, mac });
    };

    window.addEventListener('keydown', handler);

    return () => window.removeEventListener('keydown', handler);
  }, [onCommandPalette]);
}
