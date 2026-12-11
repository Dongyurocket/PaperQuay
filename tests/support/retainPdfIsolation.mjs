import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

// Every desktop discovery path belongs to this test process's temporary tree.
// Block fallback probes of real services on the developer's machine as well.
export async function isolateRetainPdf() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-isolation-'));
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    ProgramFiles: path.join(root, 'programfiles'),
    'ProgramFiles(x86)': path.join(root, 'programfiles-x86'),
    RETAINPDF_USER_DATA_DIR: path.join(root, 'userdata'),
    RETAINPDF_RUNTIME_PORTS_FILE: path.join(root, 'runtime-ports.json'),
    RETAINPDF_DESKTOP_CONFIG_FILE: path.join(root, 'desktop-config.json'),
    RETAINPDF_EXE: path.join(root, 'missing.exe'),
    RETAINPDF_API_BASE: '',
    RETAINPDF_API_KEY: 'retain-pdf-desktop',
    RETAINPDF_PADDLE_TOKEN: '',
    RETAINPDF_MINERU_TOKEN: '',
    RETAINPDF_OCR_TOKEN: '',
    RETAINPDF_TRANSLATION_API_KEY: '',
  });
  globalThis.fetch = (input, init) => {
    if (!process.env.RETAINPDF_API_BASE || new URL(String(input)).origin !== process.env.RETAINPDF_API_BASE) {
      return Promise.reject(new TypeError('Test blocked a probe outside its mock server'));
    }
    return originalFetch(input, init);
  };
  after(async () => {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return root;
}
