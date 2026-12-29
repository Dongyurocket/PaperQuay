// Test-only entry point. Exercise Chromium layout zoom on the real PaperQuay window.
const path = require('node:path');
const { app } = require('electron');
const root = path.resolve(__dirname, '../..');
const factors = new Map([['audit-zoom-1', 1], ['audit-zoom-1.25', 1.25], ['audit-zoom-1.5', 1.5]]);
app.setAppPath(root);
app.on('web-contents-created', (_event, contents) => {
  contents.on('page-title-updated', (_event, title) => {
    const factor = factors.get(title);
    if (factor) contents.setZoomFactor(factor);
  });
});
require('../../electron/main.cjs');
