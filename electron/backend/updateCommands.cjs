const path = require('node:path');

const UPDATE_REPOSITORY = {
  owner: 'Dongyurocket',
  repo: 'PaperQuay',
};
const UPDATE_CHANNEL = 'stable';
const DEFAULT_RELEASES_URL = `https://github.com/${UPDATE_REPOSITORY.owner}/${UPDATE_REPOSITORY.repo}/releases`;
const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${UPDATE_REPOSITORY.owner}/${UPDATE_REPOSITORY.repo}/releases/latest`;
const RELEASE_CHECK_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_INSTALL_SHUTDOWN_TIMEOUT_MS = 5000;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;

/**
 * Validate an external release/download URL strictly against `^https?://`.
 * Rejects `file:`, `javascript:`, `data:`, `smb:`, custom URI handlers, and malformed URLs.
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeHttpUrl(value) {
  const raw = String(value ?? '').trim();
  if (!HTTP_URL_PREFIX_PATTERN.test(raw)) {
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeExternalHttpUrl(value) {
  return Boolean(sanitizeHttpUrl(value));
}

/**
 * @returns {{
 *   DEFAULT_JSON_MAX_BYTES: number,
 *   DEFAULT_JSON_TIMEOUT_MS: number,
 *   fetchJsonLimited: (
 *     url: string,
 *     label: string,
 *     options?: { headers?: Record<string, string>, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal },
 *   ) => Promise<any>,
 *   resolveLimit: (value: unknown, fallback: number) => number,
 * }}
 */
function loadHttpIO() {
  return require(path.join(__dirname, 'httpIO.cjs'));
}

function cleanVersion(value) {
  const text = String(value ?? '').trim().replace(/^app-v/i, '').replace(/^v/i, '');
  const match = text.match(/\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?/);
  return match ? match[0] : '';
}

function compareVersionParts(left, right) {
  for (let index = 0; index < 3; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) {
      return delta > 0 ? 1 : -1;
    }
  }

  return 0;
}

function compareVersions(leftValue, rightValue) {
  const left = cleanVersion(leftValue);
  const right = cleanVersion(rightValue);

  if (!left || !right) {
    return left === right ? 0 : left ? 1 : -1;
  }

  const [leftCore, leftPrerelease = ''] = left.split('-');
  const [rightCore, rightPrerelease = ''] = right.split('-');
  const coreDelta = compareVersionParts(
    leftCore.split('.').map((part) => Number(part) || 0),
    rightCore.split('.').map((part) => Number(part) || 0),
  );

  if (coreDelta !== 0) {
    return coreDelta;
  }

  if (leftPrerelease === rightPrerelease) {
    return 0;
  }

  if (!leftPrerelease) {
    return 1;
  }

  if (!rightPrerelease) {
    return -1;
  }

  return leftPrerelease.localeCompare(rightPrerelease);
}

/**
 * @param {{ isPackaged: boolean }} app
 * @param {string} [platform]
 */
function getAutoUpdateSupport(app, platform = process.platform) {
  if (!app.isPackaged) {
    return {
      supported: false,
      reason: 'development',
    };
  }

  if (platform === 'win32') {
    return {
      supported: true,
      channel: 'nsis',
      reason: '',
    };
  }

  return {
    supported: false,
    reason: 'self-build-only',
  };
}

function normalizeRelease(release) {
  if (!release || typeof release !== 'object') {
    return null;
  }

  const version = cleanVersion(release.tag_name || release.name);
  if (!version) {
    return null;
  }

  return {
    version,
    tagName: String(release.tag_name ?? ''),
    name: String(release.name ?? ''),
    url: sanitizeHttpUrl(release.html_url),
    publishedAt: String(release.published_at ?? ''),
    notes: typeof release.body === 'string' ? release.body : '',
    assets: Array.isArray(release.assets)
      ? release.assets.map((asset) => ({
        name: String(asset?.name ?? ''),
        url: sanitizeHttpUrl(asset?.browser_download_url),
        size: Number(asset?.size ?? 0),
      })).filter((asset) => asset.name && asset.url)
      : [],
  };
}

function sanitizeResolvedRelease(release) {
  if (!release || typeof release !== 'object') {
    return null;
  }
  const version = cleanVersion(release.version || release.tagName || release.tag_name || release.name);
  if (!version) {
    return null;
  }
  return {
    version,
    tagName: String(release.tagName ?? release.tag_name ?? ''),
    name: String(release.name ?? ''),
    url: sanitizeHttpUrl(release.url ?? release.html_url),
    publishedAt: String(release.publishedAt ?? release.published_at ?? ''),
    notes: typeof release.notes === 'string'
      ? release.notes
      : (typeof release.body === 'string' ? release.body : ''),
    assets: Array.isArray(release.assets)
      ? release.assets.map((asset) => ({
        name: String(asset?.name ?? ''),
        url: sanitizeHttpUrl(asset?.url ?? asset?.browser_download_url),
        size: Number(asset?.size ?? 0),
      })).filter((asset) => asset.name && asset.url)
      : [],
  };
}

/**
 * @param {{ timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [options]
 */
async function fetchLatestRelease(options = {}) {
  const {
    DEFAULT_JSON_MAX_BYTES,
    DEFAULT_JSON_TIMEOUT_MS,
    fetchJsonLimited,
    resolveLimit,
  } = loadHttpIO();
  const data = await fetchJsonLimited(LATEST_RELEASE_API_URL, 'GitHub release check', {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'PaperQuay-Updater',
    },
    timeoutMs: resolveLimit(options?.timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
    maxBytes: resolveLimit(options?.maxBytes, Math.min(RELEASE_CHECK_MAX_BYTES, DEFAULT_JSON_MAX_BYTES)),
    signal: options?.signal,
  });

  const release = normalizeRelease(data);
  if (!release) {
    throw new Error('GitHub latest release did not include a valid PaperQuay version.');
  }

  return release;
}

const { getElectronModule } = require('../shared/electronRuntime.cjs');

function createNoopAutoUpdater() {
  return {
    channel: UPDATE_CHANNEL,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    allowDowngrade: false,
    logger: null,
    on() {},
    checkForUpdates: async () => null,
    downloadUpdate: async () => null,
    quitAndInstall() {},
  };
}

/**
 * @param {{
 *   app: { isPackaged: boolean, getVersion: () => string },
 *   shell?: { openExternal: (url: string) => Promise<void> | void },
 *   autoUpdater?: any,
 *   fetchLatestRelease?: (options?: { timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }) => Promise<any>,
 *   shutdownBackend?: (options?: { timeoutMs?: number }) => Promise<any>,
 *   installShutdownTimeoutMs?: number,
 *   platform?: string,
 * }} context
 */
function createUpdateCommands(context) {
  const { app } = context;
  const electron = getElectronModule();
  const shell = context.shell ?? electron?.shell;
  const autoUpdater = context.autoUpdater ?? (
    electron ? require('electron-updater').autoUpdater : createNoopAutoUpdater()
  );
  const resolveLatestRelease = typeof context.fetchLatestRelease === 'function'
    ? context.fetchLatestRelease
    : fetchLatestRelease;
  const shutdownBackend = typeof context.shutdownBackend === 'function'
    ? context.shutdownBackend
    : null;
  const installShutdownTimeoutMs = Number.isFinite(Number(context.installShutdownTimeoutMs))
    ? Math.max(0, Number(context.installShutdownTimeoutMs))
    : DEFAULT_INSTALL_SHUTDOWN_TIMEOUT_MS;
  const platform = typeof context.platform === 'string' && context.platform
    ? context.platform
    : process.platform;
  const state = {
    checking: false,
    downloading: false,
    downloaded: false,
    downloadedVersion: '',
    installing: false,
    downloadProgress: null,
    error: '',
    latestRelease: null,
    updateAvailableFromUpdater: false,
  };

  /** @type {Promise<any> | null} */
  let checkPromise = null;
  /** @type {Promise<any> | null} */
  let downloadPromise = null;
  /** @type {Promise<any> | null} */
  let installPromise = null;

  autoUpdater.channel = UPDATE_CHANNEL;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = {
    info: (...args) => console.info('[autoUpdater]', ...args),
    warn: (...args) => console.warn('[autoUpdater]', ...args),
    error: (...args) => console.error('[autoUpdater]', ...args),
    debug: (...args) => console.debug('[autoUpdater]', ...args),
  };

  autoUpdater.on('error', (error) => {
    state.error = error instanceof Error ? error.message : String(error ?? '');
    state.checking = false;
    state.downloading = false;
  });

  autoUpdater.on('update-available', () => {
    state.updateAvailableFromUpdater = true;
  });

  autoUpdater.on('update-not-available', () => {
    state.updateAvailableFromUpdater = false;
  });

  autoUpdater.on('download-progress', (progress) => {
    state.downloadProgress = {
      percent: Number(progress?.percent ?? 0),
      transferred: Number(progress?.transferred ?? 0),
      total: Number(progress?.total ?? 0),
      bytesPerSecond: Number(progress?.bytesPerSecond ?? 0),
    };
  });

  autoUpdater.on('update-downloaded', (info) => {
    state.downloaded = true;
    state.downloadedVersion = cleanVersion(info?.version) || state.latestRelease?.version || state.downloadedVersion;
    state.downloading = false;
    state.downloadProgress = {
      percent: 100,
      transferred: state.downloadProgress?.total ?? 0,
      total: state.downloadProgress?.total ?? 0,
      bytesPerSecond: 0,
    };
  });

  function buildStatus(extra = {}) {
    const support = getAutoUpdateSupport(app, platform);
    const currentVersion = cleanVersion(app.getVersion());
    const latestVersion = state.latestRelease?.version ?? '';
    const hasUpdate = latestVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;
    const canDownload = Boolean(
      hasUpdate &&
      support.supported &&
      state.updateAvailableFromUpdater &&
      !state.downloading &&
      !state.downloaded &&
      !state.installing,
    );

    return {
      platform,
      packaged: app.isPackaged,
      currentVersion,
      latestVersion,
      hasUpdate,
      checking: state.checking,
      downloading: state.downloading,
      downloaded: state.downloaded,
      downloadProgress: state.downloadProgress,
      autoUpdateSupported: support.supported,
      autoUpdateChannel: support.channel ?? '',
      autoUpdateUnsupportedReason: support.reason,
      canDownload,
      canInstall: Boolean(support.supported && state.downloaded && !state.installing),
      error: state.error,
      releaseName: state.latestRelease?.name ?? '',
      releaseNotes: state.latestRelease?.notes ?? '',
      releaseDate: state.latestRelease?.publishedAt ?? '',
      releaseUrl: sanitizeHttpUrl(state.latestRelease?.url) || DEFAULT_RELEASES_URL,
      assets: state.latestRelease?.assets ?? [],
      ...extra,
    };
  }

  async function checkForLatestRelease() {
    if (checkPromise) {
      return checkPromise;
    }
    // Never clobber an active download or installation with a concurrent re-check.
    if (downloadPromise || state.downloading || installPromise || state.installing) {
      return buildStatus();
    }

    const run = (async () => {
      state.checking = true;
      state.error = '';

      try {
        const rawRelease = await resolveLatestRelease();
        const nextRelease = sanitizeResolvedRelease(rawRelease);
        if (!nextRelease) {
          throw new Error('GitHub latest release did not include a valid PaperQuay version.');
        }

        const support = getAutoUpdateSupport(app, platform);
        const currentVersion = cleanVersion(app.getVersion());
        const hasUpdate = compareVersions(nextRelease.version, currentVersion) > 0;
        const preserveDownloaded = Boolean(
          hasUpdate
          && state.downloaded
          && state.downloadedVersion
          && compareVersions(nextRelease.version, state.downloadedVersion) === 0,
        );

        state.latestRelease = nextRelease;

        if (preserveDownloaded) {
          // Keep downloaded state, progress, and install readiness intact on same-version re-check.
          state.downloaded = true;
          state.updateAvailableFromUpdater = true;
        } else {
          state.downloaded = false;
          state.downloadedVersion = '';
          state.downloadProgress = null;
          state.updateAvailableFromUpdater = false;

          if (support.supported && hasUpdate) {
            const result = await autoUpdater.checkForUpdates();
            if (typeof result?.isUpdateAvailable === 'boolean') {
              state.updateAvailableFromUpdater = result.isUpdateAvailable;
            }
          }
        }
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error ?? '');
      } finally {
        state.checking = false;
      }

      return buildStatus();
    })();

    checkPromise = run;
    try {
      return await run;
    } finally {
      if (checkPromise === run) {
        checkPromise = null;
      }
    }
  }

  async function downloadLatestUpdate() {
    if (downloadPromise) {
      return downloadPromise;
    }
    if (installPromise || state.installing) {
      throw new Error('PaperQuay update installation is already in progress.');
    }

    const run = (async () => {
      if (checkPromise) {
        await checkPromise;
      }

      const status = buildStatus();

      if (!status.autoUpdateSupported) {
        throw new Error('Automatic update installation is not supported on this build.');
      }

      if (!status.hasUpdate) {
        throw new Error('No newer PaperQuay release is available.');
      }

      if (state.downloaded && state.downloadedVersion && compareVersions(status.latestVersion, state.downloadedVersion) === 0) {
        return buildStatus();
      }

      if (!state.updateAvailableFromUpdater) {
        const checkResult = await autoUpdater.checkForUpdates();
        if (typeof checkResult?.isUpdateAvailable === 'boolean') {
          state.updateAvailableFromUpdater = checkResult.isUpdateAvailable;
        }
        if (!state.updateAvailableFromUpdater) {
          throw new Error('No installable PaperQuay update is currently available from the auto-updater.');
        }
      }

      state.downloading = true;
      state.error = '';

      try {
        await autoUpdater.downloadUpdate();
      } catch (error) {
        state.error = error instanceof Error ? error.message : String(error ?? '');
        throw error;
      } finally {
        state.downloading = false;
      }

      return buildStatus();
    })();

    downloadPromise = run;
    try {
      return await run;
    } finally {
      if (downloadPromise === run) {
        downloadPromise = null;
      }
    }
  }

  async function installDownloadedUpdate() {
    if (installPromise) {
      return installPromise;
    }

    const status = buildStatus();
    if (!status.canInstall) {
      throw new Error('No downloaded PaperQuay update is ready to install.');
    }

    const run = (async () => {
      state.installing = true;
      try {
        // Flush SQLite WAL, drain note indexers, and stop RAG workers BEFORE NSIS launches.
        if (shutdownBackend) {
          let timeoutHandle = null;
          const hardCapMs = installShutdownTimeoutMs + 500;
          try {
            await Promise.race([
              Promise.resolve(shutdownBackend({ timeoutMs: installShutdownTimeoutMs })),
              new Promise((resolve) => {
                timeoutHandle = setTimeout(resolve, hardCapMs);
                if (typeof timeoutHandle.unref === 'function') {
                  timeoutHandle.unref();
                }
              }),
            ]);
          } catch (error) {
            console.warn('[autoUpdater] Backend shutdown before quitAndInstall failed.', error);
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
          }
        }

        autoUpdater.quitAndInstall(false, true);
        return buildStatus({ installing: true });
      } catch (error) {
        state.installing = false;
        throw error;
      }
    })();

    installPromise = run;
    try {
      return await run;
    } finally {
      if (!state.installing && installPromise === run) {
        installPromise = null;
      }
    }
  }

  return {
    app_update_get_status() {
      return buildStatus();
    },

    async app_update_check() {
      return checkForLatestRelease();
    },

    async app_update_download() {
      return downloadLatestUpdate();
    },

    async app_update_install() {
      return installDownloadedUpdate();
    },

    /** @param {{ url?: string }} [args] */
    async app_update_open_release_page(args) {
      const explicitUrl = args && typeof args === 'object' && args.url !== undefined ? args.url : undefined;
      const targetUrl = explicitUrl !== undefined
        ? sanitizeHttpUrl(explicitUrl)
        : sanitizeHttpUrl(buildStatus().releaseUrl);
      if (!targetUrl) {
        throw new Error('Blocked unsafe external update URL: only http:// and https:// URLs are allowed.');
      }
      await shell.openExternal(targetUrl);
      return buildStatus();
    },
  };
}

module.exports = {
  cleanVersion,
  compareVersions,
  createUpdateCommands,
  fetchLatestRelease,
  getAutoUpdateSupport,
  isSafeExternalHttpUrl,
  normalizeRelease,
  sanitizeHttpUrl,
};
