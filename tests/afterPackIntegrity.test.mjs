import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  assertAsarIntegrityResourceEntries,
  assertPackagedElectronFuses,
  assertPackagedRuntimeDependencies,
  assertWindowsAsarIntegrityResource,
  electronExecutablePath,
  resolveElectronFuseConfig,
} = require('../electron/afterPack.cjs');
const { FuseState } = require('@electron/fuses/dist/constants');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

const HARDENED_FUSES = {
  runAsNode: true,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
};

const ENABLED_WIRE = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: FuseState.ENABLE,
  [FuseV1Options.EnableCookieEncryption]: FuseState.ENABLE,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
  [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FuseState.ENABLE,
  [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
};

function createContext({
  electronPlatformName = 'win32',
  appOutDir = 'C:\\out\\win-unpacked',
  electronFuses = { ...HARDENED_FUSES },
  asyncGenerate = false,
} = {}) {
  const flipCalls = [];
  const buildConfig = (config) => ({
    version: '1',
    [FuseV1Options.RunAsNode]: config.runAsNode,
    [FuseV1Options.EnableCookieEncryption]: config.enableCookieEncryption,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]:
      config.enableNodeOptionsEnvironmentVariable,
    [FuseV1Options.EnableNodeCliInspectArguments]: config.enableNodeCliInspectArguments,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]:
      config.enableEmbeddedAsarIntegrityValidation,
    [FuseV1Options.OnlyLoadAppFromAsar]: config.onlyLoadAppFromAsar,
  });
  return {
    flipCalls,
    appOutDir,
    electronPlatformName,
    packager: {
      appInfo: { productFilename: 'PaperQuay' },
      config: { electronFuses },
      generateFuseConfig: asyncGenerate
        ? async (config) => buildConfig(config)
        : (config) => buildConfig(config),
      async addElectronFuses(context, fuseConfig) {
        flipCalls.push({ context, fuseConfig });
      },
    },
  };
}

test('afterPack flips the configured fuses before reading the final wire (sync and async generateFuseConfig)', async () => {
  for (const asyncGenerate of [false, true]) {
    const context = createContext({ asyncGenerate });
    const reads = [];

    await assertPackagedElectronFuses(context, {
      async readFuseWire(executablePath) {
        reads.push(executablePath);
        return ENABLED_WIRE;
      },
    });

    assert.equal(context.flipCalls.length, 1, 'fuses must be applied inside afterPack');
    assert.equal(
      context.flipCalls[0].fuseConfig[FuseV1Options.EnableEmbeddedAsarIntegrityValidation],
      true,
    );
    assert.equal(context.flipCalls[0].fuseConfig[FuseV1Options.OnlyLoadAppFromAsar], true);
    assert.equal(
      context.flipCalls[0].fuseConfig[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
      false,
    );
    assert.equal(
      context.flipCalls[0].fuseConfig[FuseV1Options.EnableNodeCliInspectArguments],
      false,
    );
    assert.equal(context.flipCalls[0].fuseConfig[FuseV1Options.EnableCookieEncryption], true);
    assert.equal(context.flipCalls[0].fuseConfig[FuseV1Options.RunAsNode], true);
    assert.deepEqual(reads, [path.join('C:\\out\\win-unpacked', 'PaperQuay.exe')]);
  }
});

test('afterPack rejects a binary whose security or ASAR integrity fuses drift from policy', async () => {
  const context = createContext();

  const weakenedWires = [
    { ...ENABLED_WIRE, [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.DISABLE },
    { ...ENABLED_WIRE, [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FuseState.DISABLE },
    { ...ENABLED_WIRE, [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.ENABLE },
    { ...ENABLED_WIRE, [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.ENABLE },
    { ...ENABLED_WIRE, [FuseV1Options.EnableCookieEncryption]: FuseState.DISABLE },
    { ...ENABLED_WIRE, [FuseV1Options.RunAsNode]: FuseState.DISABLE },
    null,
  ];
  for (const wire of weakenedWires) {
    await assert.rejects(
      assertPackagedElectronFuses(context, { readFuseWire: async () => wire }),
      /ASAR integrity fuses/,
    );
  }
});

test('afterPack refuses to build when the fuse configuration was weakened', async () => {
  const weakenedConfigs = [
    { ...HARDENED_FUSES, onlyLoadAppFromAsar: false },
    { ...HARDENED_FUSES, enableEmbeddedAsarIntegrityValidation: false },
    { ...HARDENED_FUSES, enableNodeOptionsEnvironmentVariable: true },
    { ...HARDENED_FUSES, enableNodeCliInspectArguments: true },
    { ...HARDENED_FUSES, enableCookieEncryption: false },
    { ...HARDENED_FUSES, runAsNode: false },
    null,
  ];
  for (const electronFuses of weakenedConfigs) {
    const context = createContext({ electronFuses });
    await assert.rejects(
      assertPackagedElectronFuses(context, { readFuseWire: async () => ENABLED_WIRE }),
      /electronFuses must enable/,
    );
  }
});

test('fuse config falls back to the explicit V1 wire when the packager helper is absent and package.json satisfies policy', async () => {
  const config = resolveElectronFuseConfig({
    config: { electronFuses: { ...HARDENED_FUSES } },
  });

  assert.equal(config.version, '1');
  assert.equal(config[FuseV1Options.RunAsNode], true);
  assert.equal(config[FuseV1Options.EnableCookieEncryption], true);
  assert.equal(config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(config[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(config[FuseV1Options.OnlyLoadAppFromAsar], true);

  const packageJson = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
  const repoConfig = resolveElectronFuseConfig({ config: packageJson.build });
  assert.equal(repoConfig[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(repoConfig[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(repoConfig[FuseV1Options.EnableCookieEncryption], true);
  assert.equal(repoConfig[FuseV1Options.RunAsNode], true);
});

test('executable path follows the platform layout', () => {
  assert.equal(electronExecutablePath(createContext()), path.join('C:\\out\\win-unpacked', 'PaperQuay.exe'));
  assert.equal(
    electronExecutablePath(createContext({ electronPlatformName: 'darwin', appOutDir: '/out/mac' })),
    path.join('/out/mac', 'PaperQuay.app'),
  );

  const linuxContext = createContext({ electronPlatformName: 'linux', appOutDir: '/out/linux' });
  linuxContext.packager.executableName = 'paperquay';
  assert.equal(electronExecutablePath(linuxContext), path.join('/out/linux', 'paperquay'));
});

test('ELECTRONASAR payload must describe app.asar with an sha256 hash', () => {
  const valid = [{ file: 'resources\\app.asar', alg: 'sha256', value: 'a'.repeat(64) }];
  assert.doesNotThrow(() => assertAsarIntegrityResourceEntries(valid));

  // electron-builder 实际写出大写 SHA256。
  assert.doesNotThrow(() =>
    assertAsarIntegrityResourceEntries([
      { file: 'resources\\app.asar', alg: 'SHA256', value: 'b'.repeat(64) },
    ]),
  );

  for (const entries of [
    null,
    [],
    [{ file: 'resources\\other.asar', alg: 'sha256', value: 'abc' }],
    [{ file: 'resources\\app.asar', alg: 'md5', value: 'abc' }],
    [{ file: 'resources\\app.asar', alg: 'sha256', value: '' }],
    [{ file: 'resources\\app.asar', alg: 'sha256', value: 42 }],
  ]) {
    assert.throws(
      () => assertAsarIntegrityResourceEntries(entries),
      /ELECTRONASAR|app\.asar/,
      `payload should be rejected: ${JSON.stringify(entries)}`,
    );
  }
});

test('Windows ASAR integrity resource is read from the packaged executable', async () => {
  const context = createContext();
  const reads = [];
  await assertWindowsAsarIntegrityResource(context, {
    async readEntries(executablePath) {
      reads.push(executablePath);
      return [{ file: 'resources\\app.asar', alg: 'sha256', value: 'b'.repeat(64) }];
    },
  });
  assert.deepEqual(reads, [path.join('C:\\out\\win-unpacked', 'PaperQuay.exe')]);

  await assert.rejects(
    assertWindowsAsarIntegrityResource(context, { readEntries: async () => null }),
    /ELECTRONASAR/,
  );
});

test('non-Windows platforms skip the PE resource check', async () => {
  const context = createContext({ electronPlatformName: 'linux' });
  let reads = 0;
  await assertWindowsAsarIntegrityResource(context, {
    async readEntries() {
      reads += 1;
      return [];
    },
  });
  assert.equal(reads, 0);
});

test('F5: assertPackagedRuntimeDependencies hard-fails on missing or corrupt app.asar when asar is enabled', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-afterpack-asar-'));
  try {
    const resourcesDir = path.join(dir, 'resources');
    await fs.mkdir(path.join(resourcesDir, 'app', 'electron'), { recursive: true });
    await fs.writeFile(path.join(resourcesDir, 'app', 'electron', 'preload.bundle.cjs'), '// fallback\n');

    const makeCtx = (asarConfig) => ({
      appOutDir: dir,
      electronPlatformName: 'win32',
      packager: {
        projectDir: process.cwd(),
        config: { asar: asarConfig },
        getResourcesDir: () => resourcesDir,
      },
    });

    // Missing app.asar must hard-fail for both boolean true and object asar configs
    await assert.rejects(
      assertPackagedRuntimeDependencies(makeCtx(true)),
      /app\.asar is missing/i,
    );
    await assert.rejects(
      assertPackagedRuntimeDependencies(makeCtx({ smartUnpack: true })),
      /app\.asar is missing/i,
    );

    // Corrupt app.asar must hard-fail instead of falling back to resources/app
    await fs.writeFile(path.join(resourcesDir, 'app.asar'), 'NOT_A_VALID_ASAR_ARCHIVE');
    await assert.rejects(
      assertPackagedRuntimeDependencies(makeCtx(true)),
      /Failed to read app\.asar/i,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
