export interface ImeKeyboardEventLike {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  } | null;
}

/**
 * Detect whether a keyboard event occurred during IME composition (e.g. Chinese/Japanese/Korean
 * input confirmation with Enter). Checking both `nativeEvent.isComposing` and legacy `keyCode === 229`
 * prevents premature submission across Chromium/Electron and WebKit.
 */
export function isImeComposing(event: ImeKeyboardEventLike | null | undefined): boolean {
  if (!event) return false;
  return Boolean(
    event.isComposing
    || event.nativeEvent?.isComposing
    || event.keyCode === 229
    || event.nativeEvent?.keyCode === 229,
  );
}
