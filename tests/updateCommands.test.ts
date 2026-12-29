import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as { load: (content: string) => any };
const {
  cleanVersion,
  compareVersions,
  createUpdateCommands,
  getAutoUpdateSupport,
} = require('../electron/backend/updateCommands.cjs') as {
  cleanVersion: (value: unknown) => string;
  compareVersions: (left: unknown, right: unknown) => number;
  createUpdateCommands: (context: {
    app: { isPackaged: boolean; getVersion: () => string };
    shell?: { openExternal: (url: string) => Promise<void> | void };
    autoUpdater?: any;
    fetchLatestRelease?: () => Promise<any>;
    platform?: string;
  }) => {
    app_update_get_status: () => any;
    app_update_check: () => Promise<any>;
    app_update_download: () => Promise<any>;
    app_update_install: () => Promise<any>;
    app_update_open_release_page: () => Promise<any>;
  };
  getAutoUpdateSupport: (app: { isPackaged: boolean }, platform?: string) => {
    supported: boolean;
    channel?: string;
    reason: string;
  };
};

const {
  DEFAULT_ELECTRON_MIRROR,
  DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR,
  isCiEnvironment,
  resolveBuildMirrorEnv,
} = require('../electron/build.cjs') as {
  DEFAULT_ELECTRON_MIRROR: string;
  DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR: string;
  isCiEnvironment: (env?: Record<string, string | undefined>) => boolean;
  resolveBuildMirrorEnv: (
    args?: string[],
    env?: Record<string, string | undefined>,
  ) => Record<string, string>;
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeRelease(version = '0.6.11') {
  return {
    version,
    tagName: `app-v${version}`,
    name: `PaperQuay v${version}`,
    url: `https://github.com/Dongyurocket/PaperQuay/releases/tag/app-v${version}`,
    publishedAt: '2026-12-16T00:00:00Z',
    notes: 'Release notes',
    assets: [],
  };
}

class MockAutoUpdater extends EventEmitter {
  channel = '';
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  logger: any = null;
  checkCalls = 0;
  downloadCalls = 0;
  quitAndInstallCalls: Array<[boolean, boolean]> = [];
  onCheck: (updater: MockAutoUpdater) => Promise<any>;
  onDownload: (updater: MockAutoUpdater) => Promise<any>;

  constructor(options: {
    onCheck?: (updater: MockAutoUpdater) => Promise<any>;
    onDownload?: (updater: MockAutoUpdater) => Promise<any>;
  } = {}) {
    super();
    this.onCheck = options.onCheck ?? (async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.6.10' } }));
    this.onDownload = options.onDownload ?? (async () => {});
  }

  async checkForUpdates() {
    this.checkCalls += 1;
    return this.onCheck(this);
  }

  async downloadUpdate() {
    this.downloadCalls += 1;
    return this.onDownload(this);
  }

  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean) {
    this.quitAndInstallCalls.push([isSilent, isForceRunAfter]);
  }
}

test('cleanVersion normalizes PaperQuay release tags', () => {
  assert.equal(cleanVersion('app-v0.1.19'), '0.1.19');
  assert.equal(cleanVersion('v1.2.3'), '1.2.3');
});

test('compareVersions orders semantic versions and prereleases', () => {
  assert.equal(compareVersions('0.1.20', '0.1.19'), 1);
  assert.equal(compareVersions('0.1.19', '0.1.19'), 0);
  assert.equal(compareVersions('0.1.19-beta.1', '0.1.19'), -1);
});

test('getAutoUpdateSupport disables automatic install in development', () => {
  assert.deepEqual(getAutoUpdateSupport({ isPackaged: false }), {
    supported: false,
    reason: 'development',
  });
});

test('automatic updates are limited to maintained Windows packages', () => {
  assert.deepEqual(getAutoUpdateSupport({ isPackaged: true }, 'win32'), {
    supported: true, channel: 'nsis', reason: '',
  });
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.deepEqual(getAutoUpdateSupport({ isPackaged: true }, platform), {
      supported: false, reason: 'self-build-only',
    });
  }
});

test('createUpdateCommands keeps canDownload false when updater returns isUpdateAvailable: false with updateInfo', async () => {
  const autoUpdater = new MockAutoUpdater({
    onCheck: async () => ({
      isUpdateAvailable: false,
      updateInfo: { version: '0.6.10' },
    }),
  });
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });

  const status = await commands.app_update_check();
  assert.equal(status.hasUpdate, true);
  assert.equal(status.autoUpdateSupported, true);
  assert.equal(status.canDownload, false);
  assert.equal(status.canInstall, false);
  assert.equal(autoUpdater.checkCalls, 1);

  await assert.rejects(
    () => commands.app_update_download(),
    /No installable PaperQuay update/i,
  );
  assert.equal(autoUpdater.checkCalls, 2);
  assert.equal(autoUpdater.downloadCalls, 0);
  assert.equal(commands.app_update_get_status().downloading, false);
});

test('createUpdateCommands enables canDownload when updater returns isUpdateAvailable: true', async () => {
  const autoUpdater = new MockAutoUpdater({
    onCheck: async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: '0.6.11' },
    }),
  });
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });

  const status = await commands.app_update_check();
  assert.equal(status.hasUpdate, true);
  assert.equal(status.canDownload, true);
  assert.equal(status.canInstall, false);
  assert.equal(autoUpdater.channel, 'stable');
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
});

test('createUpdateCommands falls back to update-available and update-not-available events when isUpdateAvailable is omitted', async () => {
  let mode: 'available' | 'not-available' | 'silent' = 'available';
  const autoUpdater = new MockAutoUpdater({
    onCheck: async (updater) => {
      if (mode === 'available') {
        updater.emit('update-available', { version: '0.6.11' });
      } else if (mode === 'not-available') {
        updater.emit('update-not-available', { version: '0.6.10' });
      }
      return { updateInfo: { version: '0.6.11' } };
    },
  });
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });

  const availableStatus = await commands.app_update_check();
  assert.equal(availableStatus.canDownload, true);

  mode = 'not-available';
  const notAvailableStatus = await commands.app_update_check();
  assert.equal(notAvailableStatus.canDownload, false);

  mode = 'silent';
  const silentStatus = await commands.app_update_check();
  assert.equal(silentStatus.canDownload, false);
});

test('createUpdateCommands tracks download progress, update-downloaded, and app_update_install', async () => {
  let midDownloadSnapshot: any = null;
  let commandsRef: ReturnType<typeof createUpdateCommands> | null = null;
  const autoUpdater = new MockAutoUpdater({
    onCheck: async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: '0.6.11' },
    }),
    onDownload: async (updater) => {
      updater.emit('download-progress', {
        percent: 42.5,
        transferred: 425,
        total: 1000,
        bytesPerSecond: 250,
      });
      midDownloadSnapshot = commandsRef?.app_update_get_status();
      updater.emit('update-downloaded', { version: '0.6.11' });
    },
  });
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });
  commandsRef = commands;

  await commands.app_update_check();
  await assert.rejects(
    () => commands.app_update_install(),
    /No downloaded PaperQuay update is ready to install/,
  );

  const downloadedStatus = await commands.app_update_download();
  assert.equal(midDownloadSnapshot?.downloading, true);
  assert.equal(midDownloadSnapshot?.canDownload, false);
  assert.deepEqual(midDownloadSnapshot?.downloadProgress, {
    percent: 42.5,
    transferred: 425,
    total: 1000,
    bytesPerSecond: 250,
  });

  assert.equal(downloadedStatus.downloading, false);
  assert.equal(downloadedStatus.downloaded, true);
  assert.equal(downloadedStatus.canDownload, false);
  assert.equal(downloadedStatus.canInstall, true);
  assert.deepEqual(downloadedStatus.downloadProgress, {
    percent: 100,
    transferred: 1000,
    total: 1000,
    bytesPerSecond: 0,
  });

  const installStatus = await commands.app_update_install();
  assert.equal(installStatus.installing, true);
  assert.deepEqual(autoUpdater.quitAndInstallCalls, [[false, true]]);
});

test('createUpdateCommands rolls back downloading state and records error when downloadUpdate fails', async () => {
  const autoUpdater = new MockAutoUpdater({
    onCheck: async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: '0.6.11' },
    }),
    onDownload: async () => {
      throw new Error('network connection reset');
    },
  });
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });

  await commands.app_update_check();
  await assert.rejects(
    () => commands.app_update_download(),
    /network connection reset/,
  );

  const status = commands.app_update_get_status();
  assert.equal(status.downloading, false);
  assert.equal(status.downloaded, false);
  assert.equal(status.canInstall, false);
  assert.equal(status.canDownload, true);
  assert.equal(status.error, 'network connection reset');
});

test('createUpdateCommands opens the release page through shell.openExternal', async () => {
  const openedUrls: string[] = [];
  const autoUpdater = new MockAutoUpdater();
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.10' },
    platform: 'win32',
    autoUpdater,
    shell: {
      openExternal: async (url) => {
        openedUrls.push(url);
      },
    },
    fetchLatestRelease: async () => makeRelease('0.6.11'),
  });

  await commands.app_update_open_release_page();
  await commands.app_update_check();
  await commands.app_update_open_release_page();

  assert.deepEqual(openedUrls, [
    'https://github.com/Dongyurocket/PaperQuay/releases',
    'https://github.com/Dongyurocket/PaperQuay/releases/tag/app-v0.6.11',
  ]);
});

test('electron/build.cjs recognizes CI environment truthy and falsy values', () => {
  for (const truthy of ['true', 'TRUE', '1', 'yes', 'github']) {
    assert.equal(isCiEnvironment({ CI: truthy }), true, `expected CI=${truthy} to be truthy`);
  }
  for (const falsy of ['false', 'FALSE', '0', 'no', 'off', '', '   ', undefined]) {
    assert.equal(isCiEnvironment({ CI: falsy }), false, `expected CI=${String(falsy)} to be falsy`);
  }
});

test('electron/build.cjs skips default npmmirror injection in CI unless explicitly configured', () => {
  for (const ciValue of ['true', '1']) {
    const resolved = resolveBuildMirrorEnv(['--win', '--x64', '--publish', 'never'], { CI: ciValue });
    assert.equal(resolved.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
    assert.equal(resolved.ELECTRON_MIRROR, undefined);
    assert.equal(resolved.npm_config_electron_mirror, undefined);
    assert.equal(resolved.ELECTRON_BUILDER_BINARIES_MIRROR, undefined);
    assert.equal(resolved.npm_config_electron_builder_binaries_mirror, undefined);
  }

  const withExplicitElectronMirror = resolveBuildMirrorEnv(['--win', '--x64'], {
    CI: 'true',
    ELECTRON_MIRROR: 'https://mirror.example.org/electron/',
  });
  assert.equal(withExplicitElectronMirror.ELECTRON_MIRROR, 'https://mirror.example.org/electron/');
  assert.equal(withExplicitElectronMirror.npm_config_electron_mirror, 'https://mirror.example.org/electron/');
  assert.equal(withExplicitElectronMirror.ELECTRON_BUILDER_BINARIES_MIRROR, undefined);
  assert.equal(withExplicitElectronMirror.npm_config_electron_builder_binaries_mirror, undefined);

  const withExplicitBinariesMirror = resolveBuildMirrorEnv(['--win', '--x64'], {
    CI: '1',
    npm_config_electron_builder_binaries_mirror: 'https://mirror.example.org/builder-binaries/',
  });
  assert.equal(withExplicitBinariesMirror.ELECTRON_MIRROR, undefined);
  assert.equal(
    withExplicitBinariesMirror.ELECTRON_BUILDER_BINARIES_MIRROR,
    'https://mirror.example.org/builder-binaries/',
  );
  assert.equal(
    withExplicitBinariesMirror.npm_config_electron_builder_binaries_mirror,
    'https://mirror.example.org/builder-binaries/',
  );
});

test('electron/build.cjs injects default npmmirror URLs for local builds except mac-only targets', () => {
  for (const env of [{}, { CI: 'false' }, { CI: '0' }]) {
    const resolved = resolveBuildMirrorEnv(['--win', '--x64'], env);
    assert.equal(resolved.ELECTRON_MIRROR, DEFAULT_ELECTRON_MIRROR);
    assert.equal(resolved.npm_config_electron_mirror, DEFAULT_ELECTRON_MIRROR);
    assert.equal(resolved.ELECTRON_BUILDER_BINARIES_MIRROR, DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR);
    assert.equal(resolved.npm_config_electron_builder_binaries_mirror, DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR);
  }

  const macOnly = resolveBuildMirrorEnv(['--mac'], {});
  assert.equal(macOnly.ELECTRON_MIRROR, undefined);
  assert.equal(macOnly.ELECTRON_BUILDER_BINARIES_MIRROR, undefined);

  const macAndWin = resolveBuildMirrorEnv(['--mac', '--win'], {});
  assert.equal(macAndWin.ELECTRON_MIRROR, DEFAULT_ELECTRON_MIRROR);
  assert.equal(macAndWin.ELECTRON_BUILDER_BINARIES_MIRROR, DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR);
});

test('GitHub build and release workflows enforce permissions, npm audit, verify-first order, version check, and overwrite guard', async () => {
  const buildWorkflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'build.yml');
  const releaseWorkflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

  const buildWorkflow = yaml.load(fs.readFileSync(buildWorkflowPath, 'utf8'));
  assert.equal(buildWorkflow?.permissions?.contents, 'read');
  const buildSteps: any[] = buildWorkflow?.jobs?.build?.steps ?? [];
  const buildInstallIdx = buildSteps.findIndex((step) => step.run === 'npm ci');
  const buildAuditIdx = buildSteps.findIndex((step) => step.run === 'npm audit --omit=dev --audit-level=high');
  assert.ok(buildInstallIdx >= 0, 'build.yml should run npm ci');
  assert.ok(buildAuditIdx > buildInstallIdx, 'build.yml should run npm audit --omit=dev --audit-level=high after npm ci');

  const releaseWorkflow = yaml.load(fs.readFileSync(releaseWorkflowPath, 'utf8'));
  assert.equal(releaseWorkflow?.permissions?.contents, 'read');
  const allowOverwriteInput = releaseWorkflow?.on?.workflow_dispatch?.inputs?.allow_overwrite;
  assert.equal(allowOverwriteInput?.type, 'boolean');
  assert.equal(allowOverwriteInput?.default, false);

  const jobs = releaseWorkflow?.jobs ?? {};
  for (const job of [buildWorkflow.jobs.build, jobs.verify]) {
    assert.equal(job['timeout-minutes'], 25);
    const runTests = job.steps.find(step => step.run === 'npm test');
    assert.equal(runTests['timeout-minutes'], 15);
    assert.equal(runTests.env.PAPERQUAY_TEST_DIAGNOSTICS, '1');
    const diagnostics = job.steps.find(step => step.with?.path === '.tmp-work/test-diagnostics');
    assert.ok(job.steps.indexOf(diagnostics) > job.steps.indexOf(runTests));
    assert.match(diagnostics.uses, /^actions\/upload-artifact@/);
    assert.match(diagnostics.if, /failure\(\)/);
  }
  const normalizeNeeds = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];

  const selector = jobs['select-build'];
  assert.deepEqual(selector.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(normalizeNeeds(jobs.verify?.needs), ['select-build']);
  const force = releaseWorkflow.on.workflow_dispatch.inputs.force_full_verify;
  assert.equal(force.type, 'boolean');
  assert.equal(force.default, false);
  assert.deepEqual(normalizeNeeds(jobs['create-release']?.needs), ['verify']);
  assert.deepEqual(normalizeNeeds(jobs['build-electron']?.needs), ['verify', 'create-release']);
  assert.deepEqual(normalizeNeeds(jobs['publish-release']?.needs), ['verify', 'create-release', 'build-electron']);

  const tagTriggers: string[] = releaseWorkflow?.on?.push?.tags ?? [];
  assert.ok(tagTriggers.includes('v*'), 'release.yml should trigger on standard SemVer v* tags');
  assert.ok(tagTriggers.includes('app-v*'), 'release.yml should keep backward compatibility with legacy app-v* tags');

  const verifySteps: any[] = jobs.verify?.steps ?? [];
  for (const command of [
    'npm ci', 'node node_modules/electron/install.js', 'npm run lint', 'npm run typecheck', 'npm run preload:bundle',
    'npx vite build', 'npm run mcp:bundle', 'node scripts/mcp-doctor.cjs --ci', 'npm test',
    'node --test tests/axeAudit.test.mjs', 'node --test tests/mineruReaderLayout.test.mjs', 'npm run verify:desktop',
  ]) {
    assert.equal(verifySteps.find(step => step.run === command)?.if, "needs.select-build.outputs.mode != 'reuse'", command);
  }
  for (const name of ['Verify release version consistency', 'Verify candidate release notes', 'Verify living doc versions',
    'Setup Node', 'Audit production dependencies (high/critical)']) {
    const step = verifySteps.find(step => step.name === name);
    assert.ok(step);
    assert.equal(step.if, undefined, name);
  }
  const verifyInstallIdx = verifySteps.findIndex((step) => step.run === 'npm ci');
  const verifyAuditIdx = verifySteps.findIndex((step) => step.run === 'npm audit --package-lock-only --omit=dev --audit-level=high');
  assert.ok(verifyInstallIdx >= 0, 'release.yml verify job should run npm ci');
  assert.ok(verifyAuditIdx > verifyInstallIdx, 'release.yml verify job should run production npm audit after npm ci');

  const versionCheckStep = verifySteps.find((step) =>
    typeof step.with?.script === 'string' && step.with.script.includes('package-lock.json'),
  );
  assert.ok(versionCheckStep, 'release.yml verify job should include a version consistency check step');
  assert.match(versionCheckStep.with.script, /package\.json/);
  assert.match(versionCheckStep.with.script, /package-lock\.json/);
  assert.match(versionCheckStep.with.script, /packages\?\.\[''\]\?\.version/);
  assert.match(versionCheckStep.with.script, /refs\/tags\//);
  assert.match(versionCheckStep.with.script, /app-v/);
  const compileGithubScript = (script: string) =>
    new Function('context', 'core', 'github', 'require', `return (async () => {\n${script}\n})();`);

  const runVersionCheck = async (options: {
    ref: string;
    pkgVersion: string;
    lockVersion: string;
    lockRootVersion: string;
  }) => {
    const failed: string[] = [];
    const info: string[] = [];
    const mockRequire = (id: string) => {
      if (id !== 'fs') throw new Error(`Unexpected require(${id})`);
      return {
        readFileSync(file: string) {
          if (file === 'package.json') return JSON.stringify({ version: options.pkgVersion });
          if (file === 'package-lock.json') {
            return JSON.stringify({
              version: options.lockVersion,
              packages: { '': { version: options.lockRootVersion } },
            });
          }
          throw new Error(`Unexpected readFileSync(${file})`);
        },
      };
    };
    await compileGithubScript(versionCheckStep.with.script)(
      { ref: options.ref },
      { setFailed: (msg: string) => failed.push(msg), info: (msg: string) => info.push(msg) },
      {},
      mockRequire,
    );
    return { failed, info };
  };

  assert.equal(
    (await runVersionCheck({
      ref: 'refs/tags/v0.13.0',
      pkgVersion: '0.13.0',
      lockVersion: '0.13.0',
      lockRootVersion: '0.13.0',
    })).failed.length,
    0,
  );
  assert.match(
    (await runVersionCheck({
      ref: 'refs/tags/v0.13.1',
      pkgVersion: '0.13.0',
      lockVersion: '0.13.0',
      lockRootVersion: '0.13.0',
    })).failed[0] ?? '',
    /Tag version mismatch/,
  );
  assert.match(
    (await runVersionCheck({
      ref: 'refs/tags/release-0.13.0',
      pkgVersion: '0.13.0',
      lockVersion: '0.13.0',
      lockRootVersion: '0.13.0',
    })).failed[0] ?? '',
    /Unexpected release tag format/,
  );
  assert.equal(
    (await runVersionCheck({
      ref: 'refs/tags/app-v0.6.10',
      pkgVersion: '0.6.10',
      lockVersion: '0.6.10',
      lockRootVersion: '0.6.10',
    })).failed.length,
    0,
  );
  assert.match(
    (await runVersionCheck({
      ref: 'refs/tags/app-v0.6.11',
      pkgVersion: '0.6.10',
      lockVersion: '0.6.10',
      lockRootVersion: '0.6.10',
    })).failed[0] ?? '',
    /Tag version mismatch/,
  );
  assert.match(
    (await runVersionCheck({
      ref: 'refs/heads/main',
      pkgVersion: '0.6.10',
      lockVersion: '0.6.10',
      lockRootVersion: '0.6.9',
    })).failed[0] ?? '',
    /Version mismatch between package\.json and package-lock\.json|Version mismatch/,
  );

  const createReleaseStep = (jobs['create-release']?.steps ?? []).find((step: any) => step.id === 'release');
  assert.ok(createReleaseStep?.with?.script, 'release.yml create-release job should have release script');
  assert.match(createReleaseStep.with.script, /!item\.draft/);
  assert.match(createReleaseStep.with.script, /context\.eventName === 'workflow_dispatch'/);
  assert.match(createReleaseStep.with.script, /allow_overwrite/);
  assert.match(createReleaseStep.with.script, /core\.setFailed/);

  const runCreateRelease = async (options: {
    eventName: string;
    ref: string;
    inputs?: Record<string, unknown>;
    existingReleases: any[];
  }) => {
    const failed: string[] = [];
    const outputs: Record<string, string> = {};
    const updates: any[] = [];
    const creates: any[] = [];
    const mockRequire = (id: string) => {
      if (id !== 'fs') throw new Error(`Unexpected require(${id})`);
      return {
        existsSync: () => false,
        readFileSync(file: string) {
          if (file === 'package.json') return JSON.stringify({ version: '0.6.10' });
          throw new Error(`Unexpected readFileSync(${file})`);
        },
      };
    };
    await compileGithubScript(createReleaseStep.with.script)(
      {
        eventName: options.eventName,
        ref: options.ref,
        sha: 'abc123',
        repo: { owner: 'Dongyurocket', repo: 'PaperQuay' },
        payload: { inputs: options.inputs },
      },
      {
        setFailed: (msg: string) => failed.push(msg),
        setOutput: (key: string, val: string) => { outputs[key] = val; },
      },
      {
        paginate: async () => options.existingReleases,
        rest: {
          repos: {
            listReleases: () => {},
            updateRelease: async (params: any) => {
              updates.push(params);
              return { data: { id: params.release_id, draft: Boolean(params.draft) } };
            },
            createRelease: async (params: any) => {
              creates.push(params);
              return { data: { id: 999, draft: true } };
            },
            deleteRelease: async () => {},
          },
        },
      },
      mockRequire,
    );
    return { failed, outputs, updates, creates };
  };

  const freshDispatch = await runCreateRelease({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/main',
    existingReleases: [],
  });
  assert.equal(freshDispatch.failed.length, 0);
  assert.equal(freshDispatch.outputs.tag_name, 'v0.6.10');
  assert.equal(freshDispatch.outputs.version, '0.6.10');
  assert.equal(freshDispatch.creates[0]?.tag_name, 'v0.6.10');

  const freshSemverPush = await runCreateRelease({
    eventName: 'push',
    ref: 'refs/tags/v0.6.10',
    existingReleases: [],
  });
  assert.equal(freshSemverPush.failed.length, 0);
  assert.equal(freshSemverPush.outputs.tag_name, 'v0.6.10');
  assert.equal(freshSemverPush.outputs.version, '0.6.10');

  const publishedRelease = {
    id: 42,
    tag_name: 'app-v0.6.10',
    name: 'PaperQuay v0.6.10',
    draft: false,
    created_at: '2026-12-15T00:00:00Z',
  };

  const blockedPush = await runCreateRelease({
    eventName: 'push',
    ref: 'refs/tags/app-v0.6.10',
    existingReleases: [publishedRelease],
  });
  assert.match(blockedPush.failed[0] ?? '', /Refusing to overwrite/i);
  assert.equal(blockedPush.updates.length, 0);
  assert.equal(blockedPush.creates.length, 0);

  const blockedDispatchDefault = await runCreateRelease({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/main',
    inputs: { allow_overwrite: false },
    existingReleases: [publishedRelease],
  });
  assert.match(blockedDispatchDefault.failed[0] ?? '', /Refusing to overwrite/i);
  assert.equal(blockedDispatchDefault.updates.length, 0);

  const allowedOverwrite = await runCreateRelease({
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/main',
    inputs: { allow_overwrite: true },
    existingReleases: [publishedRelease],
  });
  assert.equal(allowedOverwrite.failed.length, 0);
  assert.equal(allowedOverwrite.updates.length, 1);
  assert.equal(allowedOverwrite.outputs.release_id, '42');
});
