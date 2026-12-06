import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installPdfJsAnnotationGuard, registerPdfAnnotationUiManager } from '../src/features/pdf/pdfJsAnnotationGuard.ts';

test('PDF.js annotation events are isolated from editable controls and inactive tabs', () => {
  const dom = new JSDOM('<div id="pdf"></div><textarea></textarea>');
  const { document, Node, Element } = dom.window;
  Object.assign(globalThis, { document, Node, Element });
  const pdf = document.querySelector('#pdf') as HTMLElement;
  const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
  let calls = 0;
  const prototype = {
    keydown(event: Event) { calls += 1; event.preventDefault(); },
    drop() { calls += 1; },
  };
  installPdfJsAnnotationGuard(prototype);
  const manager = Object.create(prototype);
  let active = true;
  const unregister = registerPdfAnnotationUiManager(manager, { container: pdf, isActive: () => active });

  const externalKey = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true });
  textarea.dispatchEvent(externalKey);
  manager.keydown(externalKey);
  assert.equal(externalKey.defaultPrevented, false);
  assert.equal(calls, 0);

  active = false;
  const hiddenKey = new dom.window.KeyboardEvent('keydown', { cancelable: true });
  manager.keydown(hiddenKey);
  assert.equal(calls, 0);

  active = true;
  const pdfKey = new dom.window.KeyboardEvent('keydown', { cancelable: true });
  pdf.dispatchEvent(pdfKey);
  manager.keydown(pdfKey);
  assert.equal(pdfKey.defaultPrevented, true);
  assert.equal(calls, 1);

  manager.drop(new dom.window.Event('drop'));
  assert.equal(calls, 1, 'global drops cannot silently enable PDF stamp mode');
  unregister();
  dom.window.close();
});
