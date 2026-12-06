export interface PdfAnnotationUiManagerScope {
  container: HTMLElement;
  isActive: () => boolean;
  allowImageDropStamp?: boolean;
}

const scopes = new WeakMap<object, PdfAnnotationUiManagerScope>();
const installed = new WeakSet<object>();
const methods = ['keydown', 'keyup', 'copy', 'cut', 'paste', 'dragOver', 'drop'] as const;

export function registerPdfAnnotationUiManager(manager: object, scope: PdfAnnotationUiManagerScope) {
  scopes.set(manager, scope);
  return () => scopes.delete(manager);
}

function editable(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
  ));
}

export function installPdfJsAnnotationGuard(prototype?: object) {
  if (!prototype) return;
  if (installed.has(prototype)) return;
  const handlers = prototype as Record<string, (this: object, event: Event) => unknown>;
  for (const method of methods) {
    const original = handlers[method];
    if (typeof original !== 'function') continue;
    handlers[method] = function (event: Event) {
      const scope = scopes.get(this);
      // Managers are registered immediately by the viewer's synchronous event.
      if (!scope?.isActive()) return;
      const contains = (target: EventTarget | null) => target instanceof Node && scope.container.contains(target);
      const focused = scope.container.ownerDocument.activeElement;
      if (method === 'dragOver' || method === 'drop') {
        if (!scope.allowImageDropStamp || !contains(event.target)) return;
      } else {
        if ((editable(event.target) && !contains(event.target)) || (editable(focused) && !contains(focused))) return;
        if (!contains(event.target) && !contains(focused)) return;
      }
      return original.call(this, event);
    };
  }
  installed.add(prototype);
}
