import { useEffect, type RefObject } from 'react';
import { hasOpenDialog } from '../../../ui/dialog';

export function useDetailsDrawerFocus(
  open: boolean,
  setOpen: (open: boolean) => void,
  libraryRootRef: RefObject<HTMLDivElement | null>,
  detailsDrawerRef: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!open) return undefined;
    const drawer = detailsDrawerRef.current;
    const opener = libraryRootRef.current?.querySelector<HTMLButtonElement>('[data-library-open-details-drawer]');
    drawer?.querySelector<HTMLButtonElement>('[data-library-close-details-drawer]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!drawer || event.defaultPrevented || hasOpenDialog() || document.querySelector('[role="menu"]')) return;
      if (event.key === 'Escape' && !drawer.querySelector('[data-paper-edit-form]')) {
        event.preventDefault();
        setOpen(false);
      }
      if (event.key !== 'Tab') return;
      const controls = Array.from(drawer.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]',
      )).filter(el => el.getClientRects().length && !el.closest('[hidden], [inert]'));
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!drawer.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      opener?.focus();
    };
  }, [open, setOpen, libraryRootRef, detailsDrawerRef]);
}
