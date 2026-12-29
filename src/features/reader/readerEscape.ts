const modalLayers = '[role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]';

export function hasVisibleReaderLayer(additional = '') {
  const selector = additional ? modalLayers + ', ' + additional : modalLayers;
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).some(
    (element) => element.getClientRects().length > 0 && !element.closest('[inert], [hidden]'),
  );
}

export const readerFloatingLayers = '[data-testid="pdf-find-bar"], [data-reader-selection], [data-annotation-popover]';
