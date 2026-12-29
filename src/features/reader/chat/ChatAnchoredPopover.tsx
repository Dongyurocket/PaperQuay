import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { placeAnchoredMenu } from '../../../utils/anchoredMenu';

export function ChatAnchoredPopover({
  anchor, id, label, width, className, onClose, children,
}: {
  anchor: RefObject<HTMLButtonElement>;
  id: string;
  label: string;
  width: number;
  className: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    const trigger = anchor.current;
    if (!trigger) return;
    const update = () => {
      const { left, width: placedWidth, top, bottom, maxHeight } = placeAnchoredMenu({
        anchor: trigger.getBoundingClientRect(), viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight, preferredWidth: width,
      });
      setStyle({ left, width: placedWidth, top, bottom, maxHeight });
    };
    update();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.contains(event.target)) onClose();
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(trigger);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [anchor, width, onClose]);

  useLayoutEffect(() => {
    const target = panel.current?.querySelector<HTMLElement>('[data-initial-focus]') ?? panel.current?.querySelector('button');
    target?.focus({ preventScroll: true });
  }, []);

  return createPortal(
    <div ref={panel} id={id} role="dialog" aria-label={label} style={style}
      className={`fixed z-[9999] overflow-y-auto rounded-xl border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-float)] [&_:focus-visible]:outline [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-[var(--pq-accent)] ${className}`}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, [href]');
          const edge = controls[event.shiftKey ? 0 : controls.length - 1];
          if (event.target !== edge) return;
        } else if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        anchor.current?.focus({ preventScroll: true });
        onClose();
      }}>
      {children}
    </div>, document.body,
  );
}
