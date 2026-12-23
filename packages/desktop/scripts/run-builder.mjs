#!/usr/bin/env node
/**
 * Invokes electron-builder with explicit electronVersion resolved from the workspace root
 * (avoids hoisted node_modules detection failures) and --publish never.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const pkgDir = resolve(import.meta.dirname, '..');

let electronVersion;
try {
  electronVersion = require('electron/package.json').version;
} catch {
  console.error(
    'Electron is not installed. Run:\n  npm install --no-save -w @grantbound/harness-desktop electron@^35.0.0 electron-builder@^26.18.0',
  );
  process.exit(1);
}

let builderBin;
try {
  const builderPkgPath = require.resolve('electron-builder/package.json');
  const builderPkg = require(builderPkgPath);
  const relBin = typeof builderPkg.bin === 'string' ? builderPkg.bin : builderPkg.bin['electron-builder'];
  builderBin = resolve(dirname(builderPkgPath), relBin);
} catch {
  console.error(
    'electron-builder is not installed. Run:\n  npm install --no-save -w @grantbound/harness-desktop electron@^35.0.0 electron-builder@^26.18.0',
  );
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const env = { ...process.env };
for (const key of [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_NAME',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
  'APPLE_KEYCHAIN_PROFILE',
]) {
  if (env[key] !== undefined && env[key].trim() === '') {
    delete env[key];
  }
}

const hasMacCert = Boolean(env.CSC_LINK || env.CSC_NAME);
const hasNotarizeCreds = Boolean(
  (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID)
  || (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER)
  || env.APPLE_KEYCHAIN_PROFILE,
);

const macSigningArgs = [];
if (process.platform === 'darwin') {
  if (hasMacCert) {
    macSigningArgs.push(
      '-c.mac.hardenedRuntime=true',
      '-c.mac.entitlements=build/entitlements.mac.plist',
      '-c.mac.entitlementsInherit=build/entitlements.mac.inherit.plist',
    );
    if (hasNotarizeCreds) {
      macSigningArgs.push('-c.mac.notarize=true');
    }
  } else {
    // Ad-hoc sign the full app bundle inside-out with hardened runtime off so
    // Info.plist & resources are sealed (avoids macOS "is damaged" hard block)
    // and nested Electron frameworks match the ad-hoc Team ID on Apple Silicon.
    macSigningArgs.push(
      '-c.mac.identity=-',
      '-c.mac.hardenedRuntime=false',
      '-c.mac.gatekeeperAssess=false',
      '-c.mac.notarize=false',
    );
  }
}

const args = [
  builderBin,
  '--publish',
  'never',
  `-c.electronVersion=${electronVersion}`,
  ...macSigningArgs,
  ...extraArgs,
];

if (process.platform !== 'darwin') {
  if (!env.WIN_CSC_LINK) {
    delete env.CSC_LINK;
    delete env.CSC_KEY_PASSWORD;
  }
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === undefined) {
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  }
}

const res = spawnSync(process.execPath, args, {
  cwd: pkgDir,
  stdio: 'inherit',
  env,
});

process.exit(res.status ?? 1);
